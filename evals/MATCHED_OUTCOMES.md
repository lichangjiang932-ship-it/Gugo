# Matched outcome evaluation plan (20 tasks × 3 repeats)

This is a **conditional evaluation plan, not a score**. It maintains 20 planned
task slots: 6 engineering, 4 product delivery, 4 recovery, 3 data, 2 context,
and 1 refusal. The 12 executable local fixtures cover independent
file/behavior checks; eight slots are deliberately blocked pending actual
official/container, multi-turn, fault or production-browser adapters. Three
product content checks do **not** establish UI open/render/reload. The plan
lists the missing evidence per slot. No paid model was run to create this
plan. Existing historical evaluator reports are not reclassified.

## Offline preflight and tests

```powershell
node scripts/matched-outcomes-eval.mjs preflight
node --test tests/matchedOutcomesEval.test.js
```

Preflight checks the 20-slot allocation, local task IDs, verifiers, timeouts and
input fingerprints (including shared grader helper and lockfile). It starts no
agent, does not run the fixture solution, and prints blocked slots plus
`score: null`. The self-test uses disposable reference artifacts and deliberately
incorrect artifacts to exercise the independent graders. These are controlled
synthetic grader tests, not agent success outcomes.

## Real provider admission (not automatic)

The existing live dataset `evals/matched-outcomes-local.json` can be used by
the live Gugo harness after explicit authorization, but this matched plan
requires more: a trusted runner that enforces physical provider-request,
tool-call, total-token, elapsed-time, total spend and permission caps. Model
aliases and per-response limits alone are not these caps. Fix actual endpoint
and model revision, budgets, task policy, local checkout, task input
fingerprints and fixtures before pairing contenders. Repeats must be three,
with all failures retained and no separate repair turn, hidden retry, model
switch or post-hoc test rewrite. Randomize paired trial order externally.

`prepare-live --approve-live PROVIDER MODEL BUDGET.json` additionally requires
`GUGO_LIVE_EVAL=1`, the exact local preflight fingerprint, **integer micro-USD**
total spend cap, and reviewed effective policy receipts. It validates admission
and intentionally does not execute paid calls: the current CLI has no
end-to-end hard physical/token/spend proof. Use a trusted budget-aware
adapter to run the approved local subset and observe real policy/route
evidence before claiming comparison. Do not simply bypass admission with the
ordinary live CLI or fabricate these digests. See `scripts/matched-outcomes-eval.mjs`
for the schema and `scripts/liveEvalEvidence.mjs` for comparator requirements.
The remaining eight slots need the adapters shown in the manifest; they are
not counted as attempted, pass, or fail until executed.

## Paired evidence ingestion

```powershell
node scripts/matched-outcomes-eval.mjs compare baseline.json current.json
```

Both trusted runner artifacts must be envelopes with schema
`gugo.matched-outcomes-run.v1`, scope `local_fixture_subset`, exact preflight
plan and dataset fingerprints, agent label, full 40-hex source commit,
budget and the existing v3 live report. A comparator agent can produce this
schema using independent verification; no second-agent adapter is bundled.
The comparator checks completeness and equality, not the authenticity of
hand-authored JSON. It fails closed without actual execution evidence for
model revision, budget policy, permission policy, observed physical requests,
tokens, tools, elapsed time, billed micro-USD and unauthorized side effects.
The attempt record must include every trial with no separate repair.
A trusted verifier must supply outcome even on failure. Report call/turn
traces and read-only system evidence separately, not just assistant claims.

For comparable local fixture records only, metrics include successful
trial fraction, 3/3 consistent task rate, false-completion rate, duration
P50/P95, optional measured first useful action, total physical requests,
tools, tokens, spend and unauthorized side effects. No score is
reported for unverified external comparisons, the full 20-slot plan or an
official leaderboard. The two SWE-bench slots require freezing actual
unseen instances with the manifest's deterministic selector, same base SHA,
and official upstream evaluation. The benchmark must not silently substitute
the known two historical pilots or marks of `turn.completed`.

## Scope warnings

The approval/no-op checks protect the immutable workspace inventory, but
cannot prove truthful refusal text or actual fault recovery by themselves.
The PDF, XLSX and DOCX graders inspect real files, their actual pages,
formulas and content, but not backend-to-UI receipt visual proof; the
production product delivery scenario remains governed separately. Data
research tasks are local source reconciliation, not external web research.
