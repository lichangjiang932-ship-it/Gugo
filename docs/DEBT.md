# Engineering debt register

This is the canonical register for known engineering debt. Legacy labels such
as `A3`, `S4`, or `M3.5` found in old comments describe delivery milestones and
must not be reused as debt identifiers. New entries use `DEBT-<AREA>-NNN`, link
to reproducible evidence, and define an observable exit condition.

## DEBT-LINK-001 — Cross-turn trusted file references

**Status:** Closed
**Priority:** P2
**Area:** File delivery / message rendering

**Evidence / reproduction:** `src/lib/trustedSessionFileIndex.js` implements a deterministic session-level trusted file index (`createTrustedSessionFileIndex`) and stateful revision-fenced registry (`createScopedSessionFileIndexStore`) keyed strictly by canonical `(backendId, ownerId, sessionId)` scope and durable receipt identity (`durableReceiptId = id|turnId|canonicalPath`). `src/lib/sessionArtifactReferences.js`, `src/pages/ChatSplit/ChatMessages.jsx`, and `src/pages/ChatSplit/chatMessages/MessageRow.jsx` resolve cross-turn links strictly from persisted structured receipts (`serverDeliveryArtifactIds`, `verifiedLocalFiles`, `retainedLocalFiles`, `referencedLocalFiles`) without scanning arbitrary prose or touching the filesystem during render. Replacement supersedes older receipt identities, authoritative deletions (`delete_file` / `deletedLocalFiles` / `apply_patch` delete) evict prior links in the deleting and subsequent turns until re-verified, revocations (`revokedReceiptIds`, `revokedTurnIds`, `revokedPaths`, `revokedRoots`) fail closed, ambiguous bare basenames fail closed while disambiguated relative paths resolve, stale/out-of-order revisions are rejected, and cross-owner/cross-backend/cross-session lookups or poisoned foreign-scope message receipts fail closed.

**Exit criteria:** Met. Trusted session-level file index is keyed by backend/owner/session and durable receipt identity; covers cold reload, replacement, deletion, revocation, ambiguous names, stale responses, and cross-owner/backend/session negative boundaries; resolves only persisted authorized receipts without prose scanning or filesystem I/O.

**Verification:** `tests/trustedSessionFileIndex.test.js`, `tests/unit/TrustedSessionFileLinks.test.jsx`, `tests/artifactReferenceBoundary.test.js`, and `tests/artifactReferenceLinks.test.jsx`. Historical boundary report: `review-evidence/review-boundary-fixes/README.md`.

## DEBT-SEARCH-001 — Worst-case local history scan cost

**Status:** Closed
**Priority:** P2
**Area:** Local session search

**Evidence / reproduction:** `src/lib/localSessionSearchIndex.js` replaces full linear rescanning with WeakMap-cached per-session/per-message lowercased text and UTF-16 bigram index sets plus chunked, cancellable async execution (`searchLocalSessionsAsync`), wired through `SessionSearchModal.jsx` and `useSessionSearchResults.js`. Every session index entry is tied strictly to the caller-owned in-memory session object (preserving backend/owner/session isolation and server/local deduplication without a shared global registry), and exact substring verification preserves 1-char, CJK, multi-part content, title, and oldest-slot recall identically to linear search.

**Exit criteria:** Measure agreed synthetic history sizes and implement bounded/cancellable or indexed local search without hiding older results. Preserve backend/owner/session isolation and server/local deduplication, and report latency/work counts rather than unmeasured FPS claims.

**Verification:** `npm run benchmark:search` (`scripts/benchmark-local-search.mjs`, 500 sessions × 200 messages = 100,000 messages, 15 rounds, Node `v22.20.0`, identical results): worst-case no-match dropped from `8.805 ms` / `100,000` scanned messages to `0.229 ms` / `0` scanned messages (500/500 filtered); rare oldest-tail CJK hit dropped from `8.427 ms` / `100,000` scanned to `0.133 ms` / `200` scanned (499/500 filtered); sparse multi-session hit dropped from `10.755 ms` / `99,755` scanned to `0.158 ms` / `755` scanned (495/500 filtered). Covered by `tests/localSessionSearchIndex.test.js`, `tests/unit/SessionSearchWork.test.jsx`, `tests/unit/SidebarSearchResults.test.jsx`, and `tests/unit/SessionSearchModal.test.jsx`.

## DEBT-UI-002 — Agent template keyboard activation and verification

**Status:** Open
**Priority:** P2
**Area:** Agent template selection

**Evidence / reproduction:** At `648fd1b`, template selection is attached to a non-focusable li and the icon-only close action has no accessible name. The new real-component regression failed before the fix. The li now contains a native button and the close action uses a shared zh/en key; targeted DOM tests pass, but native browser activation has not been accepted yet.

**Exit criteria:** Native Tab/Enter/Space can select and use the correct template, Escape respects composition, focus returns to the launcher, and the existing appearance is preserved. Frozen regression gates passed (1182 test files, exit 0, 3195 source/config hashes unchanged). Keep this debt open while browser verification is blocked.

**Verification:** `tests/unit/AgentTemplateModal.test.jsx`, `tests/unit/Modal.test.jsx`, `tests/unit/SettingsModalFocus.test.jsx`; current evidence: `review-evidence/isolated-web-agent-template/verification.json`. The preview tool returned a different launch configuration on three attempts (including after directory/settings reload); all owned starts were stopped, and no visual/native-keyboard PASS is claimed.

## DEBT-VERIFY-001 — Reusable isolated Web verification

**Status:** Open
**Priority:** P2
**Area:** Verification tooling

**Evidence / reproduction:** `GUGO_LOAD_DOTENV=0` disables the explicit Vite loadEnv call but not Vite's own automatic env loading. The new opt-in `scripts/verify-isolated-web.mjs` additionally uses envDir=false, a sanitized child environment, isolated home/data/workspace/output roots, and build/preview only (no development backend). Direct worker invocation is now rejected without parent IPC; the worker validates the full environment and project cwd before importing Vite. Synthetic dotenv tests, polluted/invalid CLI rejection, and a production CLI build from an unrelated cwd pass. The synthetic dotenv fixture does not prove every future mutation of the production config's manual loadEnv gate would be caught.

**Exit criteria:** The isolated entry remains fail-closed, preserves project-anchored CSS configuration, and can launch a correctly identified preview for native UI acceptance without touching real credentials, configuration, sessions or data. Ordinary application startup remains unchanged.

**Verification:** `tests/isolatedWebVerification.test.js`, `tests/desktopSmokeEnvironment.test.js`, `tests/devServerRoutes.test.js`; `review-evidence/isolated-web-agent-template/verification.json`. Browser launch is currently blocked by the host configuration mismatch, not counted as an isolated-preview PASS.

## DEBT-VERIFY-003 — Unattributed command mutations outside a verifiable project

**Status:** Open
**Priority:** P2
**Area:** Post-mutation acceptance / artifact helper execution

**Evidence / reproduction:** A script executed without authoritative changedPaths/expected_outputs can leave the conservative `<workspace>` mutation target. Independently validated PPT/helper file receipts do not prove that an arbitrary command touched no other files. Host recovery now uses an already-enabled canonical `git_status` at the explicit project root, then reads the concrete files, but it does not enable Git permission, invent a repository, or accept selected output receipts as whole-workspace proof. A non-Git or permission-denied workspace can still correctly remain incomplete. Dirty pre-existing project files may also enlarge the verification set. Common credential/config/private-key inventory entries are not automatically read into model tool results and remain pending; this is a conservative blocklist, not a complete data-loss-prevention boundary.

**Exit criteria:** Add a bounded, authorized before/after change inventory or an equally strong execution receipt for unattributed non-Git commands, with owner/session/root binding, ignored/untracked paths, deletion and stale-evidence tests. Do not waive the workspace target by extension, filename, or the mere existence of deliverables. Prefer explicit expected_outputs where appropriate; never rerun generation just to create verification evidence.

**Verification:** `tests/automaticMutationVerification.test.js`, `tests/toolLoopExecutionRegression.test.js`; current scope and limits: `CONVERSATION_RUNTIME_HARDENING_2026-10-17.md`.

## DEBT-VERIFY-002 — Live file-delivery acceptance is unavailable

**Status:** Open
**Priority:** P2
**Area:** Explicit model-backed acceptance tooling

**Evidence / reproduction:** The approved file-link/font verification attempted a read-only current-model binding, but the session permission policy denied that action. No real model request was issued. The new CLI rejects `--live` before broker access, and direct host composition rejects non-null model bindings before env/runtime setup. Synthetic broker/transport tests are not live task success. See `review-evidence/file-links-font-live/README.md` and `tests/fileDeliveryVerification.test.js`.

**Exit criteria:** Obtain access through the normal permission process; complete exactly-three-task admission with task-specific restrictive tools, shared physical-request accounting, cancellation/approval-denial/unknown-result stop wiring, and faithful effective endpoint profile projection. Then verify production Turn → real receipts/artifacts → persisted messages → DOM links → open/download bytes → same-session reload using an isolated host. Do not enable live merely by removing the fail-closed guards. No automatic retry after unknown outcomes or provider switching.

**Verification:** `tests/fileDeliveryModelBinding.test.js`, `tests/fileDeliveryVerification.test.js`, `tests/hostVerificationPolicy.test.js`; browser and model evidence must remain separately reported. Normal product model configuration is not disabled by this verification-only restriction. The verification host no longer attaches Turn WebSocket consumers, rejects upgrade requests through its own transport plugin, and no longer exports a credential-to-process-environment projection. Any future live path must use an explicitly reviewed in-memory transport rather than reintroducing credential environment variables.

## DEBT-COUPLING-001 — Shared Loop dependency/state surface

**Status:** Closed
**Priority:** P2
**Area:** Loop architecture

**Evidence / reproduction:** The bundled runtime originally declared 243 shared bag dependencies and passed raw mutable `s` to every phase. On 2026-12-05, static imports were decoupled from `s.d` (`243 -> 41 -> 19`, `-92.2%`), 17 micro-modules were consolidated (`server/services/loop/` `96 -> 80` files including `runtimePhaseSurface.js`), and `server/services/loop/runtimePhaseSurface.js` (`// @ts-check`, checked by `tsconfig.protocol-pilot.json` + `types/loop-phase-surface.ts` + negative TS fixtures `phase-port-key.ts` and `phase-surface-name.ts`) now wraps every one of the 14 phases in `server/services/loop/runtime.js` (including `finalizeRuntime`) with a fail-closed phase-specific read-only dependency port (`scopePhaseDependencies`, 0–6 keys per phase) and a checked writable-state surface (`createPhaseStateSurface`).

**Exit criteria:** Met. All 14 production loop phases receive phase-specific read-only ports and checked writable-state surfaces via `runtime.js` (`surfaceForPhase`), AST/CI validation (`npm run deps:check` / `validatePhaseDependencyPorts`) enforces phase port coverage against source consumption, TypeScript strict pilot + negative fixtures verify compile-time port boundaries, and independent phase tests (`tests/loopPhaseSurfaces.test.js`) plus full recovery/permission regression demonstrate preserved behavior without lowering call budgets.

**Verification:** `tests/loopPhaseSurfaces.test.js`, `tests/verificationObservationStage.test.js`, `tests/taskVerificationRepair.test.js`, `tests/loopDependencyBag.test.js`, `npm run deps:check`, `npm run typecheck`.

## DEBT-ACCEPT-001 — Goal-level acceptance coverage

**Status:** Open
**Priority:** P1
**Area:** Task acceptance

**Evidence / reproduction:** Command recognition and successful tool execution do not prove arbitrary user objectives. Legacy generic-tool acceptance and heuristic verification scope remain.

**Progress:** Explicit contract v1 binds command/cwd, final file digest, artifact ID, scoped host verification and manual confirmation using the existing Goal evidence path. Custom package checks retain distinct families and existing authorization. A task-level invoice evaluator validates actual artifacts.

Semantic goal-level acceptance follow-up (`server/services/semanticGoalAcceptance.js`): independent cross-model task review (`server/services/taskReviewer.js`) and host-side final-answer claim auditing (`server/services/loop/finalAnswerEvidenceReview.js`) now extract structured per-requirement checklists (`test_check`, `deliverable`, `error_code`, `preserve`, `behavior`), verify deterministic host evidence coverage while rejecting stale or foreign-scope evidence records, request explicit per-requirement `requirementVerdicts` from the independent reviewer, and fail-closed override rubber-stamp `pass` verdicts whenever any requirement is missing, unverifiable, omitted, or contradicted by host receipts (`tests/semanticGoalAcceptance.test.js`). Universal proof for arbitrary open-ended natural-language goals still requires broader live validation, so this debt remains honestly open.

The local acceptance checks now keep distinct test families separate, resolve conflicting review verdicts conservatively, and exclude failed edits and subsequently deleted outputs from deliverable evidence. Host evidence remains authoritative when combining structured checks. Representative real-provider traces are still outstanding.

External-control follow-up: background `start`/`Start-Process` launcher receipts now create checkpointed window-verification debt; successful target-window MCP inspection can satisfy that narrow gate. This is not universal external-action verification, process identity proof or coverage of every launch form; direct arbitrary MCP actions and free-form goals still need stronger target-bound contracts. See EXTERNAL_EXECUTION_AND_DESKTOP_MCP.md and tests/externalControlBoundaries.test.js.

**Exit criteria:** Required workflows declare sufficient independent goal outcomes, cannot weaken requirements or cite stale/foreign/unknown evidence, and representative real-provider tasks demonstrate results. Strict contract support alone does not close natural-language goal coverage or live-evaluation debt.

**Verification:** tests/taskAcceptanceContract.test.js, tests/customVerificationEntry.test.js, tests/goalAcceptanceAuthority.test.js and tests/taskOutcomesEval.test.js. See TASK_ACCEPTANCE.md for current semantics.

## DEBT-ARCH-001 — Turn execution compatibility shell

**Status:** Closed
**Priority:** P1  
**Area:** Runtime architecture

**Evidence / reproduction:** `server/services/TurnEngine.js` is now a 544-line
lifecycle and composition shell. Prompt and recovery preparation live in
`turnExecutionRuntime.js`, model-loop/checkpoint projection lives in
`turnLoopExecutionRuntime.js`, and execution lease scheduling lives in
`turnSchedulingRuntime.js`.

**Exit criteria:** Met. The class is below 600 lines and the extracted runtimes
retain atomic checkpoint commits, recovery environment fencing, terminal
evidence settlement, and lease cleanup.

**Verification:** `tests/turnEngine.test.js`,
`tests/turnPersistenceTransactions.test.js`, and `tests/turnEngineHost.test.js`.

## DEBT-ARCH-002 — Host compatibility transition surfaces

**Status:** Closed
**Priority:** P1
**Area:** Runtime architecture

**Evidence / reproduction:** The `Current transition debt` section in
`docs/KERNEL_BOUNDARY.md` now has no active compatibility-host rows. Every
formerly listed surface has an executable one-way dependency boundary. The former `TurnEngine.js` row was
retired after `DEBT-ARCH-001` recorded its focused execution runtimes and stable
runtime-port rules. The `turnEngineHost.js` row was retired after its transitive
boundary test enforced fail-closed persistence composition and prohibited both
SQLite/database selection and route imports. The `server/db.js` row was retired
after user accounts, tool permissions, auth sessions, login codes, rate limits,
and legacy JSON import moved behind focused stores injected with the facade's
connection provider. Static boundary tests now reject business-table SQL in the
bootstrap facade and reverse imports from those stores. Those settled boundaries
are no longer transition debt. The former `modelProxy.js` row was retired after
background, tool-enabled, and streaming invocation orchestration moved into the
focused `modelInvocationRuntime.js`; its boundary test preserves compatibility
export identity, prohibits static direct or transitive reverse imports, and keeps
the proxy facade limited to exports plus HTTP adapter composition. The former
`artifactGen.js` row was retired after format encoding, image preparation,
atomic writes, storage, local publication, and delivery remained behind focused
host services. `tests/artifactGenBoundary.test.js` keeps the compatibility facade
below 300 lines, limits its direct dependency set, preserves delegated export
identity, and prevents those focused services from depending back on the facade;
HTML preview and source storage now consume `artifactStorage.js` directly.

Job crash recovery now lives in `jobRuntimeRecovery.js`, including approval
resolution, running-step reset, durable recovery events, and execution-lease
fencing. `jobRuntime.js` only supplies its runtime port callbacks and no longer
owns the recovery transaction. Owner lookup caching, tenant-scoped delivery,
subscription cleanup, listener-failure isolation, and terminal owner eviction
now live in `jobRuntimeEventHub.js`; creation, recovery, and wake paths populate
that boundary before emitting instead of reaching into a facade-owned Map.
Default planning composition now lives in `jobRuntimeDefaultPlanner.js`, which
binds exploration and model execution behind the planner port while the Job
facade retains only the injected planner capability. Default planner, execution
lease/core, step executor, task-plan guard, and model-binding capabilities are
now assembled into an immutable per-runtime snapshot by
`jobRuntimeDefaultPolicyCapabilities.js`; the facade preserves its existing
constructor overrides without importing those concrete policy dependencies.
Scheduler ownership, tick tracking, bounded draining, and coalesced shutdown now
live in `jobRuntimeLoopHost.js`; wake processing, lease claim/cleanup,
preparation/recovery, terminal completion, and step execution now live in focused
tick runtimes. `jobRuntime.js` is a 220-line command/composition facade, and its
boundary tests prohibit concrete loop, planner, policy, recovery, and event-store
responsibilities from returning. The Job transition row is therefore retired.

Runtime plugin installation and uninstall settlement now live in
`runtimePluginInstallController.js` and `runtimePluginUninstallController.js`.
They own pre/post-setup compatibility checks, cancellation observation,
activation and rollback ordering, reload-generation revalidation, visibility
revocation, callback drain, effect disposal, and audit outcomes. Record removal
is generation-checked so a failed install or delayed uninstall cannot delete a
newer same-ID record. `runtimePluginReleaseController.js` owns the public
reload/uninstall callback-deadlock guards, shutdown fencing and coalescing,
pending-reload settlement, reverse-order staged/active release, and final Loop
event detachment. `runtimePluginRegistry.js` is now a sub-300-line composition host. Record
writability, contribution declarations, compatibility checks, and dependency
resolution live in `runtimePluginRegistryPolicy.js`; plugin-facing context
projection and audit snapshotting live in `runtimePluginContextFactory.js`.
Executable boundary tests prevent either focused module from importing the
registry and prevent lifecycle error policy from returning to the composition
host, so the plugin registry transition row is retired.
`runtimePluginConfigSourceController.js` owns initial resolver construction,
pre-installation source replacement, the installation-time seal, and resolver
publication after a validated reload.

Durable Agent Event delivery now crosses the v2 host exposed by
`runtimePluginHostOptions.js`. Verified immutable Releases bind publisher,
release, plugin, subscription, and event identities before registration.
`durableAgentEventConsumerHost.js` owns replay orchestration and drain ordering,
while the focused subscription stores own cursor ACK, exclusive lease fencing,
bounded retry/backoff, atomic DLQ transitions, safe-watermark calculation, and
IMMEDIATE-transaction outbox truncation. The registry retains only contribution
composition and cannot bypass those durable state boundaries.

Managed attachment HTTP operations now cross the host-created
`ManagedAttachmentStoragePort v1`. Its default SQLite/file adapter owns concrete
store calls, file descriptors, consistency checks, and stream construction;
the route receives only validated public attachment receipts and path-free
readable capabilities. Content opening binds response metadata to the
authoritative opened receipt, verifies the full SHA-256 from that opened file
descriptor before streaming, and revokes the readable capability on client
disconnect. The Turn runtime port owns validation/materialization. The SQLite
aggregate transaction no longer imports the attachment store: its concrete
adapter injects the binder while the binding remains inside the same atomic
turn-start commit. Attachment filesystem preview, staging, rollback, recovery,
and cleanup now cross `ManagedAttachmentGovernancePort v1`; only the default
SQLite/file adapter sees bucket paths and filesystem APIs. The public
user-data-governance facade selects that adapter, while preview/clear/recovery
runtimes receive only owner-scoped capability methods.

**Exit criteria:** Met. No transition rows remain; compatibility facades and
composition roots are bounded by focused ports/controllers and executable
one-way dependency tests.

**Verification:** `tests/codeDebt.test.js` requires every kernel transition row
to reference exactly one canonical Open debt record. `tests/dbStoreBoundary.test.js`
and `tests/dbStoreFacadeContracts.test.js` lock the settled database facade/store
boundary, while `tests/jobRuntimeRecoveryBoundary.test.js` prevents recovery
persistence from returning to the Job facade and
`tests/jobRuntimeEventHub.test.js` and the Job recovery boundary test preserve
tenant isolation and prevent direct owner-cache access, while
`tests/jobRuntimeDefaultPolicyCapabilities.test.js` preserves immutable,
per-runtime default capability snapshots and explicit override identity, while
`tests/jobRuntimeLoopHost.test.js` preserves active-tick tracking, bounded
draining, and shutdown coalescing, while
`tests/modelInvocationRuntimeBoundary.test.js` prevents model invocation logic
from returning to the proxy facade, and `tests/artifactGenBoundary.test.js`
protects the settled artifact facade/service direction. The focused
`tests/runtimePluginInstallController.test.js` preserves installation revalidation,
rollback ordering, settlement, and generation-safe record removal, while
`tests/runtimePluginUninstallController.test.js` preserves reload-generation
revalidation before cleanup, and `tests/runtimePluginReleaseController.test.js`
locks release ordering, callback-deadlock fencing, shutdown coalescing, and the
one-way registry-to-controller dependency. The focused
`tests/runtimePluginConfigSourceController.test.js` locks configuration-source
initialization, sealing, resolver replacement, and registry delegation.
`tests/agentEventSubscriptionStore.test.js`,
`tests/durableAgentEventConsumerHost.test.js`, and
`tests/runtimePluginDurableAgentEvents.test.js` preserve the durable v2 identity,
delivery, fencing, retry/DLQ, retention, lifecycle, and plugin-host boundaries.
Managed attachment storage/runtime/governance port and architecture tests
preserve DTO identity, path opacity, authoritative content opening, atomic
turn-start binding, recoverable user-data clearing, and one-way
runtime-to-port-to-adapter dependencies.
Boundary-specific changes also run the Turn, persistence, model proxy,
artifact, Job, runtime-plugin, migration, and managed-attachment contract suites
named by the affected row.

## DEBT-DATA-001 — Legacy schema bootstrap paths

**Status:** Closed
**Priority:** P1  
**Area:** Storage

**Evidence / reproduction:** The primary registry now owns the complete v1-v108
path. `v1InitialSchema.js` supplies the idempotent empty-database contract,
`legacyCompatibility.js` isolates the exact v2-v30 upgrade sequence, and
`v108UnifiedBootstrapSchema.js` folds the former Reasonix and defensive
bootstrap paths into the main version chain while retiring
`reasonix_schema_version`. `server/db.js` only composes and runs the registry.

**Exit criteria:** Met. Fresh, v1, legacy, and current databases reach the same
contract through one contiguous registry; upgraded Reasonix rows are preserved,
the old version key is removed, and v108 rejects bootstrap tables whose columns,
indexes, cascading foreign keys, or declared primary/conflict keys are incomplete.

**Verification:** `tests/legacySchemaCompatibility.test.js`,
`tests/dbMigrationRegistry.test.js`, `tests/dbMigration.test.js`,
`tests/dbSchemaPreflight.test.js`, and `tests/dbConflictKeyContract.test.js`.

## DEBT-NET-001 — Remaining outbound HTTP call sites

**Status:** Closed
**Priority:** P2
**Area:** Network security

**Evidence / reproduction:** Vision Assist, MCP OAuth, integration OAuth, all
four social bridges, Google Drive bearer downloads, and GitHub skill downloads
now cross `server/utils/outboundNetworkGuard.js`. Physical requests are DNS
pinned, redirects are revalidated, private and metadata addresses are denied,
and credential-bearing cross-origin redirects fail closed. Telegram attachment
messages persist only opaque file references; bot-token URLs are materialized
as bounded in-memory data URLs only after the inbound contact is authorized.

**Exit criteria:** Every user- or upstream-influenced HTTP(S) destination crosses
the central outbound guard, with explicit exceptions only for compile-time fixed
vendor endpoints.

**Verification:** `tests/outboundNetworkGuard.test.js`,
`tests/integrationOAuth.test.js`, `tests/mcpOAuth.test.js`,
`tests/socialBridgeOutbound.test.js`, `tests/connectorTools.test.js`, and
`tests/skillGithubInstall.test.js`, plus service-specific loopback,
private-address, DNS-rebinding, redirect, response-size, and secret-persistence
tests.

## DEBT-REALTIME-001 — WebSocket resource and trust boundaries

**Status:** Closed
**Priority:** P1
**Area:** Realtime transport

**Evidence / reproduction:** `server/services/turnWebSocket.js` now enforces a
1 MiB client-frame limit, rejects binary frames, accepts authentication only in
the `bearer.*` WebSocket subprotocol, validates browser Origin, rate-limits each
connection, serializes inbound handlers, caps subscriptions at 32, and closes
slow consumers above a 1 MiB send high-water mark. Replay notifications use one
O(1) dirty marker instead of an event array and drain from the durable log.

**Exit criteria:** Realtime clients cannot use URL credentials, cross-site
origins, oversized frames, message floods, unbounded subscription fan-out, or
unbounded send/replay buffers to consume server resources or reorder decisions.

**Verification:** `tests/turnWebSocket.test.js`,
`tests/turnWebSocketProtocol.test.js`, `tests/turnClient.test.js`, and
`tests/approvalDecisionWebSocket.test.js`.

## DEBT-UI-001 — Deep-history rendering cost

**Status:** Closed
**Priority:** P2  
**Area:** Chat UI performance

**Evidence / reproduction:** Before closure, jumping to a message outside the
recent 80-message tail expanded the mounted suffix through that target.

**Resolution:** Chat rendering uses a fixed 80-message sliding window. Timeline
and deep-link navigation center a bounded window on the requested message,
manual backward paging preserves a visible DOM anchor, and returning to the
bottom restores the latest bounded window without mounting the intervening
history.

**Exit criteria:** Deep-history navigation keeps mounted row count bounded and
preserves variable-height scroll anchoring, keyboard navigation, attachment
previews, and streaming updates.

**Verification:** `tests/chatHistoryWindow.test.js`,
`tests/chatMessageViewport.test.jsx`, and `tests/unit/ChatMiniTimeline.test.jsx`.

## DEBT-TYPE-001 — Runtime contract type coverage

**Status:** Open
**Priority:** P2  
**Area:** Type safety

**Evidence / reproduction:** The original `types/runtime-contracts.ts` remains a
useful schema-derived event/payload index and structural port-method check, but
`tsconfig.contracts.json` has `checkJs: false`: it did not check the JavaScript
implementations end-to-end. Compiler inspection also finds `any` return types
for the unchecked SessionAdmin, managed-attachment-runtime and subagent ports.
Before the pilot, the Turn Event discriminator widened to `string`; its opaque
JSON payload intentionally remains `Record<string, unknown>` after parsing.

**Exit criteria:** Incrementally check the stable event/protocol and kernel-port
implementations together with their production callers, deriving their types
from the existing runtime authorities. Each covered boundary must have positive
calls and negative compile fixtures; unsafe port inference and uncovered callers
must remain explicitly tracked before this debt can close.

**Progress:** `tsconfig.protocol-pilot.json` enables `checkJs: true`, `strict` and
`noEmit` for an explicit, growing set of runtime modules (the configuration is authoritative): inline-skill bounds, Turn Activity, Turn
Events, SSE transport, WebSocket protocol, the server WebSocket frame codec,
the managed-attachment governance port, the Loop host capability handshake and
durable Agent Event consumer host support. Protocol JSDoc imports use
`types/turn-protocol.ts`, derived from the same Zod schemas; checked core ports
use `types/kernel-ports.ts`. Literal event/activity kinds, type-dependent
constructor payloads, validation-result narrowing, governance adapter shape and
owner/operation inputs, the Loop v2/v3 broker capability declaration, and the
durable store/listener support boundary are checked. The production WebSocket
service uses the checked codec, while user-data clearing consumes the checked
governance port;
v1 SSE/WS and durable Agent Event v2 retain their separate authorities. No
repository-wide switch or diagnostic-suppression directive is used.

**Remaining scope:** The complete WebSocket service, remaining kernel-port
factories and their other callers, UI, model invocation and persistence modules
are not covered by this pilot. Legacy structural aliases are not a substitute
for migrating these implementations; the debt is deliberately open rather than
claiming whole-repo type safety.

**Verification:** The existing unconditional CI `npm run typecheck` now runs the
original index, the strict implementation pilot and registered negative call
fixtures; the fixture registry is authoritative. Every negative fixture must fail with its intended TypeScript error;
unresolved imports or unrelated errors cannot count as a successful check.
`tests/protocolTypecheck.test.js` also injects a wrong protocol version into the
real codec in an in-memory compiler host and requires an implementation error,
without changing the file. Protocol, codec and real WebSocket tests remain the
runtime regression baseline. `tests/codeDebt.test.js` also freezes the exact
`@ts-check` implementation list (50 files, including `server/services/loop/index.js`, pure tool-spec modules and spec-constant helpers)
and `npm run typecheck` now runs
`tsconfig.type-ratchet.json` with `checkJs: false` so each listed file is
actually checked under strict per-file `@ts-check` without pulling untyped
transitive modules into the gate. Removing a checked implementation fails the
debt gate, adding one requires updating the list and the tsconfig, and every
JavaScript entry in `tsconfig.protocol-pilot.json` must carry `@ts-check`.

## DEBT-RELEASE-001 — Desktop signing and provenance

**Status:** Open
**Priority:** P1  
**Area:** Distribution

**Evidence / reproduction:** This item was previously marked closed for the
implementation of a strict signed-release pipeline, not evidence of configured
production certificates. That path still requires credentials, electron-builder
`forceCodeSigning`, valid timestamped signatures from one certificate on the
installer and packaged application, and matching publisher/updater identities.
It still fails closed when signing prerequisites or checks fail.

On 2026-09-07 the user explicitly selected unsigned Windows distribution for
0.11.55. Version 0.11.56 explicitly retained that choice without configuring
certificates. The current `scripts/release/policy.json` binds 0.11.77 to
`windowsSigning: "unsigned"`; missing credentials do not select or downgrade
the mode. Unsigned builds require `NotSigned` on the installer and application,
retain icon/version resources, and preserve CI, the complete five-asset set,
checksums, GitHub attestations, and immutable published assets. These controls
do not satisfy the original Authenticode publisher-identity exit criterion,
so this item is open rather than claiming signing safety is complete.

**Current release decision:** The absence of publisher identity is an explicitly
accepted risk for this version, not a blocker for a release that passes the
committed unsigned policy. SmartScreen/unknown-publisher warnings remain possible;
disabling OS protection is not a mitigation. A correctly enforcing signed client
rejects unsigned updates and requires a deliberate manual migration. The updater
retains its configured signature check after SHA-512 verification and before
cache/ready state; historical distributed clients cannot be repaired retroactively.

**Exit criteria:** A version explicitly selects the signed policy and provides
verified production artifacts with valid timestamped publisher signatures;
signature/publisher failures remain fail-closed in both release and update paths.
Checksums and provenance remain independently verifiable, but cannot substitute
for Authenticode identity or establish an unsigned binary's safety.

**Verification:** `tests/desktopPackaging.test.js`, release-policy/pipeline and
updater regressions, plus policy-specific checks against the actual installer
and packaged application. A successful unsigned build does not close this item.

## DEBT-EXEC-001 — Code-mode reachability and authorization parity

**Status:** Closed
**Priority:** P1
**Area:** Agent code execution

**Evidence / reproduction:** `run_code` already had a bounded worker, canonical
schema, high-risk approval policy, and executor routing, but the real turn
projection did not classify it as code execution. Its visibility could
therefore follow unrelated file grants, while the dispatcher did not re-check
deployment trust, user tool permissions, identity, or worker-creation rate.
Older client snapshots also omitted the tool from normal turn configuration.

**Exit criteria:** Model visibility and the dispatcher share the same
fail-closed execution policy; neither direct calls nor an earlier approval can
bypass a revoked deployment or user switch. New and migrated clients expose
the tool, every call still requires one-time high-risk approval, worker creation
is rate-limited, and direct success, denial, failure, or cancellation leaves a
bounded audit record without persisting model-authored source code. Runtime
plugins cannot replace the host-bound `run_code` implementation and bypass its
worker containment or execution-time policy checks.

**Verification:** `tests/turnToolContextPolicy.test.js`,
`tests/runCodeRuntime.test.js`, `tests/toolAuditLifecycle.test.js`,
`tests/serverTurnFlow.test.js`, `tests/appStatePersistence.test.js`,
`tests/approvalPolicy.test.js`, `tests/toolRiskMetadata.test.js`, and
`tests/runtimePluginCapabilityBinding.test.js`.

## DEBT-EXEC-002 — Gate-before-start Windows process-tree ownership

**Status:** Closed
**Priority:** P1
**Area:** Execution isolation

**Evidence / reproduction:** `runProcessWithGroup` on Windows now starts only the
trusted `windowsProcessGateChild.js` gate, binds that live process identity to a
private Job Object, and waits for both the gate handshake and the worker lease
before sending the target command. The target and its descendants therefore
inherit Job membership before user code can run. A failed worker startup or
bind never sends the start request and is projected as the stable
`PROCESS_ISOLATION_FAILED` tool result instead of falling back to a bare PID or
`taskkill` cleanup path.

**Exit criteria:** The gate-before-start path uses
`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`; cancellation, timeout, and normal root
exit terminate the complete job, and cleanup succeeds only after
`QueryInformationJobObject` reports zero active processes. Lease disposal
closes the job and retained root-process handles, so worker failure also invokes
the kill-on-close boundary. Startup or ownership failure keeps the user target
gated and returns a stable failure result.

Legacy callers that pass an already-running process to `terminateProcessTree`
use a hybrid late-bind path: it identity-checks the observable descendant tree,
binds the root to a Job Object, and refuses to report success until the job and
all retained identities are empty across stable snapshots. That path cannot
retroactively recover a descendant whose complete parent chain disappeared
before its first snapshot, so this closed item does not claim atomic ownership
for arbitrary pre-existing trees.

**Verification:** `tests/processGroup.test.js` covers worker startup and runtime
failure, cancellation while preparing, bind ordering and bind failure, target
execution after a successful bind, gated descendant cleanup after the root
exits, and identity-checked late-bind cleanup of a real three-level process tree.
`tests/processGroupCancellation.test.js` verifies that cancellation waits for
the Windows child tree to release its working directory.

## DEBT-LSP-001 — Native language-server navigation

**Status:** Closed
**Priority:** P1
**Area:** Agent code intelligence

**Evidence / reproduction:** The runtime previously exposed text and heuristic
code search but no Language Server Protocol boundary. It now has an optional,
provider-neutral read-only service and a byte-accurate stdio adapter for
definition, reference, implementation, and hover queries. Provider commands
require an exact absolute-file allowlist; malformed or conflicting configuration
fails closed and leaves the model-facing tool undiscoverable.

**Exit criteria:** Main turns, planning explorers, and subagents can use the same
authorized LSP tool without acquiring write capability. Source, workspace, and
returned locations are re-authorized; cancellation, timeout, shutdown, protocol
limits, concurrency, result bounds, host sensitive-environment filtering,
runtime-injection-key rejection, and process-tree cleanup remain enforced.

**Verification:** `tests/lspService.test.js`,
`tests/lspStdioProvider.test.js`, `tests/lspRuntime.test.js`,
`tests/lspTool.test.js`, `tests/builtinLifecycleAssembly.test.js`,
`tests/headlessLifecycleAssembly.test.js`, and
`tests/serverToolCapabilities.test.js`.

## DEBT-LSP-002 — Per-query language-server cold starts

**Status:** Closed
**Priority:** P2
**Area:** Agent code intelligence

**Evidence / reproduction:** The stdio provider now keeps one reusable language
server session per canonical provider/workspace key. Open documents remain
scoped to that session and changed source is synchronized through monotonic
`didChange` versions; a single request cancellation sends `$/cancelRequest`
without terminating sibling queries.

**Exit criteria:** Met. The bounded pool isolates canonical workspaces, evicts
idle sessions, applies exponential crash backoff, refuses new work when every
process slot is leased, and tracks both active and already-evicting cleanup so
runtime shutdown cannot resolve before every child process is reaped. Existing
source/workspace authorization, environment filtering, protocol bounds, and
read-only server-request policy remain enforced.

**Verification:** Extend `tests/lspStdioProvider.test.js` and
`tests/lspRuntime.test.js` with same-workspace reuse, cross-workspace isolation,
crash recovery, cancellation isolation, idle eviction, and shutdown cleanup.

## DEBT-LSP-003 — Configuration and readiness diagnostics

**Status:** Closed
**Priority:** P2
**Area:** Operability

**Evidence / reproduction:** Authenticated system diagnostics now project the
LSP runtime through exactly four bounded fields (`enabled`, `providerCount`,
`reason`, and stable `code`). Unauthenticated callers are rejected before the
runtime is inspected, and the projection never includes command, args,
environment, cwd, or source paths. Settings distinguishes not configured,
invalid configuration, initialization failure, first-query execution failure,
and first-query protocol failure in all supported locales.

**Exit criteria:** Authenticated diagnostics expose only bounded status fields
(`enabled`, `providerCount`, `reason`, and stable `code`) without command, args,
environment, cwd, or source paths. Settings and lifecycle diagnostics clearly
separate not configured, invalid, initialization failure, and first-query
execution/protocol failure.

**Verification:** `tests/lspRuntime.test.js`,
`tests/runtimeHostDiagnostics.test.js`, `tests/builtinHttpDiagnostics.test.js`,
and `tests/unit/SettingsDiagnosticsPanel.test.jsx`.

## DEBT-PLUGIN-001 — Public plugin compatibility contract

**Status:** Closed
**Priority:** P2
**Area:** Extensibility

**Evidence / reproduction:** Runtime plugins have versioned local manifests,
capability boundaries, and a CAS-protected transactional local package store with
receipts and crash recovery. The public v1 compatibility contract now includes
offline local Marketplace metadata, deterministic conformance fixtures, Ed25519
publisher-key verification, explicit-only installation, and upgrade/deprecation
policy. Remote sources and automatic installation fail closed. Direct-local
development packages remain available but are explicitly marked publisher
unverified. `pluginDistributionContract.js` now owns the bounded distribution
snapshot, public v1/v2 receipt projection, publisher trust identity, and stored
Release reconciliation used by disk discovery, plugin definitions, package-state
projection, and runtime restore. Only a Release that genuinely predates the
distribution field receives legacy compatibility; an explicit `null`, changed
source/trust flags, receipt schema, publisher ID, or publisher key fails closed.

**Exit criteria:** Met. Disk packages and runtime transformer Releases share one
internal definition/reconciliation contract, and the public versioned specification,
conformance fixtures, discovery metadata, and upgrade/deprecation policy are
executable without weakening host authorization or artifact validation. Network
Marketplace discovery, publisher CA/revocation, and transparency services remain
explicit v1 non-goals rather than implied trust claims.

**Verification:** `docs/PLUGIN_COMPATIBILITY_V1.md`,
`tests/fixtures/plugin-compatibility-v1/`, `tests/localPluginMarketplace.test.js`,
`tests/pluginDistributionContract.test.js`, `tests/pluginDefinition.test.js`,
`tests/pluginDistribution.test.js`, `tests/runtimePluginControl.test.js`, and plugin
manifest, sandbox, lifecycle, permission, and package conformance suites.

## DEBT-I18N-001 — Legacy server failure copy

**Status:** Closed
**Priority:** P2
**Area:** Internationalization

**Evidence / reproduction:** New failed, interrupted, blocked, and cancelled Turn
events require stable uppercase codes and reject `message`, `hint`, and `reason`
presentation copy at both the top level and nested error boundary. Paused events
likewise reject the legacy free-text `reason`. The emitter removes compatibility
copy before persistence, all cancellation paths emit `TURN_CANCELLED`, and the
client renders localized copy from stable codes in both supported languages.
Existing rows remain readable only through the explicit
`parsePersistedTurnEvent()` compatibility boundary; replay projects those rows
to the same code-only public shape before any new write.

**Exit criteria:** Met. Current event writes are code-only, localized presentation
is client-owned, and pre-transition persisted/raw SSE events have a named,
read-only legacy parser rather than weakening the current write schema.

**Verification:** `tests/turnEvents.test.js`, `tests/turnEventEmitter.test.js`,
`tests/turnEventProjection.test.js`, `tests/turnEventRoutes.test.js`,
`tests/turnPersistenceTransactions.test.js`, `tests/turnCancellationRuntime.test.js`,
`tests/turnEngine.test.js`, `tests/turnClient.test.js`,
`tests/chatFlowGuards.test.js`, and `tests/i18n.test.js`.

## DEBT-I18N-002 — Monolithic translation catalog

**Status:** Closed
**Priority:** P2
**Area:** Internationalization

**Evidence / reproduction:** The UI intentionally supports only `zh` and `en`,
and legacy `ja`, `ko`, and `zh-TW` preferences normalize to English. The public
catalog API now stays in the 43-line `src/i18n/translations.js` entry point,
while translation data is split across 61 cohesive modules under
`src/i18n/domains/`; the largest domain module is 564 lines.

**Exit criteria:** Met. The public lookup API is unchanged, Chinese and English
keys remain symmetric, and `tests/codeDebt.test.js` enforces a 600-line limit
for both the entry point and every domain module.

**Verification:** `tests/codeDebt.test.js`, `tests/i18n.test.js`, and
`npm run i18n:check`.

## DEBT-EVOLUTION-001 — Runtime config automatic review orchestration

**Status:** Closed
**Priority:** P2
**Area:** Self-evolution safety

**Evidence / reproduction:** The `config:runtime` safety primitives already
provided deterministic no-side-effect replay, host-policy evaluation, explicit
local-owner approval, a second apply confirmation, CAS publication, and durable
rollback. The remaining gap was orchestration: callers had to invoke replay,
evaluation, and approval-review discovery separately. The dedicated automatic
review service and local-owner-only API now perform those audit phases together
and stop in `awaiting_explicit_approval` or `not_eligible`.

**Exit criteria:** Met. Automatic review cannot create an approval, apply a
configuration, enter canary, or expand permissions. A passing review still
requires an explicit local-owner decision and the existing second apply
confirmation; an explicitly applied change retains the existing rollback and
crash-recovery protocol.

**Verification:** `tests/evolutionConfigReview.test.js`,
`tests/evolutionConfig.test.js`, and `tests/evolutionConfigStartupRecovery.test.js`.

## DEBT-SIZE-001 — Oversized runtime implementation inventory

**Status:** Closed
**Priority:** P1
**Area:** Architecture

**Evidence / reproduction:** `tests/codeDebt.test.js` recursively measures all
JavaScript and TypeScript implementation files under `server/`, `shared/`,
`desktop/`, and `bin/`. Every pre-existing file above the 600-line preference
has an exact frozen ceiling; an unknown oversized file, growth above a ceiling,
a stale exception, or failure to ratchet a reduced ceiling fails the gate. The
former 1,303-line Codex app-server runtime has been split into runtime, process,
and contract modules below the limit, so it has no frozen exception; every
extracted module remains covered by the same scan.

The machine-readable inventory below is the sole source of frozen runtime
ceilings. A file record inherits the architectural reason and exit criteria of
its `group`; this keeps related decomposition work governed together instead of
creating dozens of copy-pasted debt entries. The test rejects duplicate paths
or groups, missing or unused groups, unactionable group text, stale files,
unregistered oversized files, growth, and shrinkage that was not ratcheted.

`artifactGen.js` is now a 253-line compatibility facade and
`evolutionOperationService.js` is a 30-line facade. Their extracted publication,
lease, lifecycle, terminal, recovery, and query modules are all below 600 lines,
so both former frozen exceptions have been removed from the inventory.

`pdfTools.js` is now a 17-line compatibility facade. PDF input/output policy,
read/render operations, transformations, and tool schemas live in focused
modules of 505 lines or fewer, so its former frozen exception is also removed.

`batchFileTools.js` is now a 21-line compatibility facade. ZIP creation,
archive catalog validation, extraction/publication, hashing, and tool schemas
live in focused modules of 467 lines or fewer, so its former frozen exception
is also removed.

`subagentRuntime.js` is now a 566-line stable facade and single-run
orchestrator. Runtime policy, tool-loop execution, durable run state, and batch
coordination live in focused modules of 327 lines or fewer, so its former
frozen exception is also removed.

`managedAttachmentRuntimeBoundary.js` now delegates its public capacity
contract to a focused limits module, `promptCompiler.js` delegates deterministic
LRU fingerprinting and cache telemetry to `promptCompilerCache.js`, and
`codeSearch.js` delegates its declarative tool schemas to
`codeSearchToolSpecs.js`. Each implementation is now below 600 lines, so their
former frozen exceptions have been removed.

`codexPluginSkills.js` now delegates discovery limits and defensive public-view
projection to focused modules, while `browserAutomation.js` delegates its CDP
transport, cancellation, and request timeout lifecycle to `browserCdpClient.js`.
Both former frozen exceptions have been removed.

`subagentRunPersistencePort.js` now delegates hostile-boundary validation and
immutable data projection to `subagentRunPersistenceBoundary.js`, leaving the
port focused on adapter preparation and lifecycle binding. Its former frozen
exception has been removed.

`evolutionRollbackService.js` now delegates outcome aggregation, breach
classification, and decision-safe telemetry projection to the pure
`evolutionRollbackMetrics.js` module. Its former frozen exception has been
removed.

`authAccount.js` now delegates SMTP diagnostics, DNS pinning, protocol flow,
and development-code response projection to `authMailTransport.js`. The
outbound-host hardening remains intact and its former frozen exception has been
removed.

`mediaTools.js` is now a 239-line compatibility facade. Binary discovery,
bounded child-process execution, path policy, and atomic commits live in
`mediaToolRuntime.js`; pure transform validation and FFmpeg command planning
live in `mediaTransformPlan.js`; declarative schemas live in
`mediaToolSpecs.js`. All extracted modules are below 600 lines, so the former
frozen exception has been removed.

`toolCallHarness.js` is now a 41-line compatibility facade. Argument parsing,
error normalization and retry, result projection, reusable primitives, and
loop guards live in five focused modules of 425 lines or fewer. Its former
frozen exception has been removed with the public import surface unchanged.

`fsShellTools.js` is now an 84-line compatibility facade. Path and grant
support, file operations, shell execution, output verification, and declarative
tool schemas live in five focused modules of 403 lines or fewer. Its former
frozen exception has been removed without changing the authorization or public
tool contract.

`nativeModelProviders.js` is now a 444-line registry, response, and streaming
facade. Anthropic and Gemini message conversion and request construction live
in the 243-line `nativeModelProviderRequests.js` module. Both are below 600
lines, so the former frozen exception has been removed with plugin override and
provider failover behavior unchanged.

`evolutionConfigJournalService.js` is now a 508-line persistence and recovery
service. Strict event and journal validation, document hashing, and fingerprint
verification live in the 167-line `evolutionConfigJournalValidation.js`
module. Both are below 600 lines, so the former frozen exception has been
removed with atomic claim, restore, and reconciliation behavior unchanged.

`codingAgentTools.js` is now a 447-line command, patch, test, and Docker
orchestrator. Streaming download and atomic commit, shared permission and
redaction support, and declarative schemas live in focused modules of 187 lines
or fewer. Its former frozen exception has been removed with the legacy exports
and download security contract preserved.

`shared/turnEvents.js` now delegates the non-durable activity schema and
constructors to `shared/turnActivity.js` while preserving the original public
exports. Both modules are below 600 lines, so the former frozen exception has
been removed without changing persisted event or transport compatibility.

`bin/cli/runOutput.js` now delegates serialized writable-stream handling to
`bin/cli/runOutputStream.js` while preserving the original public error export
and ordered output contract. Both modules are below 600 lines, so the former
frozen exception has been removed without changing text or JSONL semantics.

`desktop/main.js` now delegates main-window security and updater setup to
`desktop/mainWindowSecurity.js` and `desktop/updateSetup.js`. All three modules
are below 600 lines, so the former frozen exception has been removed while
preserving trusted navigation, permission, update, and window contracts.

`shared/artifactIntent.js` now delegates skill alias resolution, file-target
parsing, and standalone format checks to `shared/artifactIntentSupport.js`.
Both modules are below 600 lines, so its former frozen exception has been
removed without changing the shared public intent API or delivery semantics.

All previously frozen runtime implementations are now at or below 600 lines.
`bin/yma-cli.js` is a 500-line executable facade and local headless-run boundary;
server command parsing, scoped credential storage, API transport, and remote
command handlers live in `bin/cli/serverCommands.js`, while shared CLI errors
live in `bin/cli/errors.js`. All three files are below the limit, the original
entrypoint exports remain stable, and the final frozen exception is removed.

<!-- debt-size-inventory:start -->
```json
{
  "schemaVersion": 1,
  "debtId": "DEBT-SIZE-001",
  "lineLimit": 600,
  "groups": [],
  "files": []
}
```
<!-- debt-size-inventory:end -->

**Exit criteria:** Close only after every frozen runtime implementation is split
into cohesive files at or below 600 lines and the inventory is empty. Do not add
new inventory entries merely to admit newly created oversized files; an
intentional temporary exception requires a separately reviewed debt record.

**Verification:** `npm run debt:check` discovers JavaScript and TypeScript
implementation files under `server/`, `shared/`, `desktop/`, and `bin/`; rejects
new oversized files and requires the closed inventory to remain empty.

## DEBT-NET-002 — OS-level isolation for arbitrary external code

**Status:** Open
**Priority:** P2
**Area:** Local-first execution

**Evidence / reproduction:** `server/utils/shellPolicy.js` explicitly implements
an application-level command tripwire, not a security sandbox. Arbitrary Node,
Python or PowerShell programs, trusted runtime plugins and MCP stdio processes
can use networking outside the guarded HTTP APIs. Windows process-tree binding
controls lifecycle and cancellation, not network access. Renderer image proxy
and CSP enforcement close application-controlled resource bypasses but do not
make arbitrary external code air-gapped.

**Progress:** `SHELL_SANDBOX_MODE` now defaults to `auto` (explicit `host` opt-out),
auto-selecting pinned Docker (`--network=none`, read-only rootfs, auto `:ro` workspace
mounts for read-only commands) when configured. When host execution is allowed, `auto` otherwise uses
available OS controls in `os` mode: macOS Apple Seatbelt (`sandbox-exec`, write-root confinement + `(deny network*)`),
Linux Bubblewrap (`bwrap`, `--ro-bind / /`, auto `:ro`/`:rw` workspace bind + `--unshare-net`),
Windows Job Objects (default-on process/memory/UI containment), or POSIX `rlimit`.
Windows Job Objects and POSIX resource limits provide no network isolation.
These Shell controls also do not cover arbitrary stdio/plugin subprocesses.

**Exit criteria:** A supported, explicitly selected execution backend enforces
and verifies OS/container network isolation for every relevant process and
plugin boundary, with clear unsupported-platform behavior and preserved local
tool functionality. No expansion of lexical blacklists alone can close this item.

**Verification:** Current `tests/shellPolicy.test.js`, outbound-policy and
remote-image tests verify the narrower application policy. Closure also requires
real network-canary tests for inline/encoded programs, explicit executable paths,
background children and stdio/plugin execution under the selected sandbox.

## DEBT-RELEASE-002 — Production signing configuration is absent

**Status:** Open
**Priority:** P1
**Area:** Release operations

**Evidence / reproduction:** On 2026-09-07 the repository Secrets and Variables
metadata lists were empty. Release run `34021618396` failed at `Require Windows
code-signing credentials`. The signing/provenance code gate in
`DEBT-RELEASE-001` exists, but deployment prerequisites were not configured.
This remains the historical signed-path failure; it is not evidence that
credentials were later supplied or that signed distribution now works.

**Current release decision:** The user subsequently chose not to configure
signing for 0.11.55 and explicitly accepted unsigned distribution through the
version-bound release policy; 0.11.56 explicitly retained that decision. The
0.11.55 draft-publication failure did not configure or validate production
certificates. The current `scripts/release/policy.json` explicitly selects
`windowsSigning: "unsigned"` for 0.11.77. This open operations risk does not
block that release when its CI, `NotSigned`, asset, checksum and provenance gates
pass. It still blocks any selected signed release until the prerequisites are
met. Future versions must explicitly review and update the policy version;
absence of secrets is never an implicit fallback. See `docs/DESKTOP_RELEASES.md`
for the missing publisher identity, SmartScreen and manual-migration limitations.

**Exit criteria:** Configure `WINDOWS_CSC_LINK`, `WINDOWS_CSC_KEY_PASSWORD` and
the matching `WINDOWS_PUBLISHER_NAME`, then produce a verified main-line release
with valid timestamped signatures, the complete asset set, checksums and GitHub
build provenance. Published tags/assets must remain immutable.

**Verification:** Repository configuration metadata, a successful Release run,
Authenticode verification and independent `gh attestation verify`. A draft or
unsigned local installer is not proof that this item is closed.

## DEBT-KERNEL-001 — Loop kernel direct host-layer imports

**Status:** Closed
**Priority:** P1
**Area:** Loop architecture

**Evidence / reproduction:** Run `npm run deps:check` to scan both loop entry points. The direct baseline fell from 5 imports to 0. The transitive baseline fell from 136 pairs to 0 across both entry points. Tests require both baselines to remain empty. Both baselines reject new edges and stale entries.

**Progress:** The host supplies local file checks, preview verification, web search readiness, skill activation and artifact dispatch. Restricted edits require a scoped hook policy even when event hooks are disabled. Shared tool canonicalization and prompt safety helpers have independent entry points. The host injects session disclosure storage. The loop shares one read across initial selection and disclosure merging. File snapshots, checkpoint receipt lookup, local publication and artifact ownership checks now use host dispatch. The host now supplies the default ledger factory, approval checks, file path resolution, goal lookup, context recovery and PPT repair. Strict implementation checks cover 62 files, including loop context construction and external adapter isolation.

**Exit criteria:** Met. The direct baseline reaches zero; the transitive baseline shrinks to zero or to explicitly justified host-neutral modules; the loop reaches database, storage, adapter, MCP, plugin and UI capabilities only through ports injected through the loop context; unresolved dynamic loads remain fail-closed.

**Verification:** `npm run boundary:check`, `tests/loopKernelBoundary.test.js`, `tests/toolDispatchPort.test.js`, and `npm run deps:check`. The scan covers relative imports into the listed host layers. Node built-ins and ordinary service imports remain outside this measure.

## Maintenance rules

- Add an entry before intentionally accepting a known defect or architectural
  exception; do not hide it behind an unexplained suppression.
- Every entry must keep the four fields used above: status, priority,
  evidence/reproduction, exit criteria, and verification.
- Close an entry only in the same change that supplies its exit evidence. Keep
  the closed section for release history or link to the replacing design record.
- Update this register when a review proves an item obsolete; static-review line
  counts and filenames are evidence, not permanent truth.
