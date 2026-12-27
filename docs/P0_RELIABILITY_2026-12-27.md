# P0 reliability hardening — 2026-12-27

Scope: candidate based on `0f6ecc0`, branch `feat/dot-p0-reliability-20261227`.
These are fixes to reproduced reliability/security defects, not a measured
top-agent ranking or confirmation of a deployed build.

## Model response and replay boundary

The prior stream parser repeatedly copied incomplete lines and rejoined/reparsed
every SSE data field without framing limits. Declared JSON could be truncated
and interpreted as raw final text, and malformed UTF-8 could silently replace a
tool argument character. A late structured rejection could also be mistaken
for a pre-generation rejection even after generation had been observed.

- SSE/NDJSON now uses bounded, amortized-linear byte buffering and incremental
  container-completion detection. JSON syntax is still validated by JSON.parse;
  complete adjacent gateway data frames, true multiline data, CRLF, initial
  BOM and valid UTF-8 split across reads remain supported.
- Fixed parser bounds: 16 MiB per incoming raw chunk, physical line, decoded
  event or declared JSON fallback body; 256 MiB streamed bytes; 1,000,000
  chunks and frames, 4,000,000 physical lines and 16,384 data fields per
  unresolved event. These are safety bounds, not inference/context/reasoning
  budgets. Internal tests may lower, never raise, them.
- The streaming JSON fallback checks both declared length and actual raw
  body bytes. Non-streaming/background calls, stream-disabled providers and
  streaming HTTP error bodies use a separate 16 MiB / 1,000,000-chunk body
  reader. For real Fetch readers it checks before buffer growth; legacy
  wrappers exposing only text() can only be checked after materialization.
  Declared application/json or +json must be valid UTF-8 and a nonempty
  object; intentional non-JSON text compatibility remains on non-streaming
  paths. SSE also rejects decoding errors rather than substituting characters.
- Oversize and malformed responses produce stable, payload-free
  `MODEL_STREAM_LIMIT_EXCEEDED` / `MODEL_STREAM_MALFORMED_FRAME` errors,
  cancel unfinished reads and release the reader lock. A failed or
  nonsettling cancellation promise cannot replace the original result.
  Neither a malformed final fragment nor an earlier complete-looking tool
  proposal establishes a verified terminal.

For a tracked request, generation evidence is host-observed text, reasoning,
tool input or positive output usage, or recognized generation fields in the
parsed provider error envelope. A late structured 429/400/422, ambiguous
transport interruption, malformed/over-limit body or follow-up-hop rejection
that cannot establish the original POST outcome must not authorize a blind
retry, failover, compatibility fallback or final tool batch. The existing
request ID is preserved and the outcome is `MODEL_REQUEST_OUTCOME_UNKNOWN`;
earlier confirmed local
receipts remain intact and partial generation/usage is diagnostic evidence,
not a successful result. The user may reconcile the upstream record before
continuing. A demonstrably unsent request, a verified pre-generation rate-limit
or permitted named-tool rejection, an explicit protocol terminal failure and
a confirmed local reasoning stop retain their distinct outcomes. At the hard
reasoning ceiling or runaway-loop stop, cancellation confirmation is bounded
to 250 ms; an unconfirmed stop aborts locally with
`MODEL_STREAM_REASONING_STOP_UNCONFIRMED` and a tracked unknown outcome, never
a fresh inference on the assumption that the provider stopped. Confirmed
local cancellation is not proof of remote cancellation or waived billing.
A verified terminal is not reopened merely because its optional usage trailer
is missing or malformed. Cancellation after dispatch does not prove rejection.

## IM direct-message isolation and controlled upgrade

Provider classification and manager authorization now require a verified
one-to-one user conversation, independently of contact approval or an
integration's open inbound policy. See [IM direct-message safety](IM_DIRECT_MESSAGE_SAFETY.md)
for provider-specific evidence and the intentionally unsupported callback
formats. Signed non-private or unknown callbacks are acknowledged without
starting an adapter or revealing receipt/channel/contact state; authenticated
iLink polling drops group/bot/conflicting messages before reading items or
caching reply context. Telegram accepts an original private message, not an
edited_message update; an edit is acknowledged/skipped, never a second task.

- Admitted receipts bind owner, integration, provider, sender and actual chat
  identity, with a stable external event ID (or stable provider message ID
  fallback). Missing stable identity is dropped/acknowledged before receipt,
  task or vision work; no synthetic local UUID substitutes for dedup evidence.
  Only direct, current-binding receipts can dispatch or deliver;
  the legacy raw-reply helper fails closed, and sends use the durable worker
  and its state claim.
- On an integration's next start, the versioned `verified-direct:v1` binding
  retires unverified waiting/parked receipts and orphan parked payloads rather
  than silently replaying them. Interrupted dispatching/sending remains
  unknown. Existing dedup identities and terminal history are preserved under
  the receipt retention policy; no schema migration or transcript rewrite
  is required. A new internal private mapping key includes the actual peer,
  sender and binding hash, so old group/ambiguous routes or reconfigured
  integrations cannot donate conversation context. Original provider chat IDs
  remain available on the scoped receipts for verified replies.
- Intake claims and parked payloads (64 KiB maximum for untrusted intake)
  commit together; blocked/non-private inputs do not create new durable receipt rows. Per owner/integration/provider
  limits distinguish 128 active trusted receipts, 32 active parked receipts,
  4 per sender, 512 retained receipt rows linked to parking, and 10,000 total
  retained receipt rows. Waiting/parked expiry is 24 hours; terminal/uncertain
  dedup tombstones retain a bounded 30-day window. Blocking a contact retires
  its still-pending items without rewriting an already dispatched/uncertain
  outcome. These are admission/retention bounds, not a live throughput claim.

## Matched outcome grading

The prior PDF/DOCX substring oracle accepted an incorrect duration (e.g.
`119 minutes` for `19 minutes`), and the comparator allowed inconsistent
attempt duration and elapsed-budget evidence. The fixture oracle now checks
complete fact tokens, numeric claim conflicts (including superseded values
alongside correct values), and common local negations, rejecting the reproduced
false positives. This is extracted PDF text / OOXML content and fixture
structure, not visual or general natural-language verification. The matched
envelope requires the same total attempt interval (including verifier) in
duration and observed elapsed budget; optional first useful action must be
bounded and have a receipt hash, which does not authenticate its source.

[Matched outcome evaluation](../evals/MATCHED_OUTCOMES.md) also defines a
controlled loopback CLI fault test: one confirmed file write persists, a
second physical model request resets mid-tool-arguments, and a new CLI
process resumes the same durable turn without a new POST, partial file, tool
execution, active lease or fabricated verification outcome. The expected
result is an honest blocked unknown outcome, not forced completion. The
independent disk/SQLite oracle verifies actual committed evidence unchanged.
This offline acceptance does not promote the blocked live-comparison slot.
The plan still has 20 task slots / 60 planned repeats, 12 local runnable live
fixtures / 36 planned repeats, and eight blocked live slots; preflight
reports null score and no model requests. No paid model or real comparison
was run.

## Verification snapshot (focused runs; aggregate pending)

| Area | Evidence observed during implementation |
|---|---|
| Parser | 36/36 pre-change baseline; 47/47 on four files after strict JSON/UTF-8; final 12/12 new-test file includes trailing malformed vs verified terminal; targeted ESLint and AST audit pass (519 lines, max function 95 lines at that check). |
| Outcome and non-stream | 208/208 final focused model-provider/recovery regressions (16 new), including generated late errors, known rejection controls, redirected rejection, strict JSON/HTTP bodies and bounded hard-reasoning cancellation. |
| IM | 71/71 final combined isolated-fixture tests: 26 manager, 17 outbound, 13 routes, 11 Feishu WebSocket and 4 WeChat iLink; includes missing stable identity, mapping isolation and Telegram original/edit intake. |
| Matched oracle | 13/13 final grader/comparator tests; 1/1 synthetic real CLI fault acceptance; 1/1 existing healthy control. Combined grader/fault run 14/14. |

Counts are focused, may overlap, and are not an aggregate full-suite claim.
The benchmark tests start local fixtures and the real CLI, not paid models;
IM tests use synthetic signed/provider fixtures, not live accounts or
external messages. Production endpoint behavior, condition-matched
comparison, browser/desktop UI acceptance, whole-candidate gates and
deployment remain unverified at this snapshot.