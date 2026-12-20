# Changelog

All notable changes to this project are documented in this file. The format is
based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and releases
follow [Semantic Versioning](https://semver.org/).

## [0.11.79] - 2026-12-20

### Changed

- Long conversations load recent messages first. Older messages load on demand.
- PDF, image and Office validation use isolated workers with cancellation and timeouts.
- Desktop memory reports now include renderer heap usage. Streaming benchmarks report
  zoom latency separately for round trips that required a retry.

### Fixed

- Artifact selection respects corrections and distinguishes input files from requested
  outputs. Multi-file delivery checks the verified publication batch.
- Reduced-motion mode avoids unnecessary CSS transitions when zooming the conversation.
- Startup failures identify the failing phase, and pre-push checks cover changes to
  artifact rules, build identity inputs, document workflows and desktop benchmarks.

## [0.11.78] - 2026-12-18

Unsigned Windows release (`0.11.78`). Refines the adaptive work cycle, makes output and
reasoning budgets explicit, and prefers an explicitly declared native web search before the
external API fallback, on top of `0.11.77`.

### Added

- **Native web search preference**: when the provider catalog explicitly declares native web
  search for the live model binding, turns prefer it and keep the external `web_search` API
  behind the `search_tools` fallback; otherwise the external tool is only advertised when it
  is configured and the request is a web lookup. Plan and tool-free turns keep no search tools.
- **Output and reasoning budgets**: `modelBudget` separates the desired visible output from the
  combined ceiling, accounts provider-reported `reasoning_tokens`
  (`completion_tokens_details` / `output_tokens_details`), and `reasoningStopDetail` reports
  the model, effort, `max_tokens`, step limit and a lower-effort hint when reasoning stops early.
- **HTML draft policy**: `htmlDraftPolicy.js` splits a standalone page into bounded draft
  sections (head → body → sections → end) sized by remaining model calls, keeping three calls
  for creation, deliverable selection and the final answer.
- **Research milestones**: fetched sources and search result sets count as pacing milestones
  (hash-only; no query or URL text is persisted) and widen the next step window after a
  research update.
- **Configuration**: `.env.example` documents `AGENT_DESIRED_OUTPUT_TOKENS` and the adaptive
  step-limit switches; the web package includes `config/models.capabilities.json`.

### Changed

- `modelInvocationRuntime` records `budget.result` (measured prompt/completion/reasoning tokens,
  finish reason, classification) and attaches `reasoningBudget` to `REASONING_RUNAWAY` errors.
- `executionShortStep` keeps the writer's allowance for unfocused artifact steps and preserves
  the `checkpoint_progress` identity for recovery; the turn host no longer hard-codes a 96k
  reasoning character ceiling.
- `chatToolSelection` leaves `manage_todos` out of a single-script edit unless planning was
  requested; `needsPlan` receives the standalone-page decision at both disclosure and dispatch.
- `acceptanceGate` requires a newer receipt than the failed attempt when re-submitting a failed
  criterion and accepts `inspect_visual_artifact` image payloads as readback.
- Headless approval frames accept `{ decision }`; LSP errors live in `server/core/lspError.js`;
  artifact heuristics read builtin tool names from the `toolSchemaCatalog` groups.
- Shell sandbox documentation and defaults now describe `SHELL_SANDBOX_MODE=auto` (Docker
  first, then available OS controls; explicit `host` opts out).
- Web search messages and error copy now describe the external API as the fallback
  (`zh`/`en` i18n updated); the runtime capability block explains native-first search.

### Fixed

- Benchmark task-input fingerprints now hash input directories and verifier files once per
  selection, and local verifier commands run with an OS-only sanitized environment.
- Incomplete-turn presentation shows the reasoning-stop cause (model, effort, `max_tokens`,
  step limit, lower-effort hint) separately from generic budget exhaustion (`zh`/`en`).

### Docs

- Updated `ADAPTIVE_WORK_CYCLE.md`, `CONFIGURATION.md`, `DEBT.md`, `DESKTOP_RELEASES.md`,
  `WORKTREE_REVIEW.md`, `README.md` and `.env.example`.

## [0.11.77] - 2026-12-18

Unsigned Windows release (`0.11.77`). Carries the adaptive work cycle, evidence-backed task
acceptance, delivery fast path, progress/reasoning recovery, goal dependency planning, and
model-quality/budget governance built on top of `0.11.76`.

### Added

- **Adaptive work cycle**: model-authored task checklists (`manage_todos`) trigger bounded
  planning; subsequent steps reuse fresh read receipts, batch independent reads, and update
  plans dynamically. Compaction keeps unfinished goals and pending checks. Draft text fragments
  (`draft_text`) are scoped to the turn and composed only into declared write fields.
- **Evidence-backed acceptance**: `acceptanceGate` pins deterministic acceptance criteria from
  host receipts (files, commands, artifacts, scoped checks) and rejects self-reported
  completion; `finalAnswerEvidenceReview` audits claimed mutations and checks against real
  tool evidence; independent reviewer verdicts remain separate from host proof.
- **Delivery fast path**: when a single verified local HTML source exists under the managed
  delivery contract, a short reference lets the model propose publication without re-sending
  the whole page; the host re-verifies path, hash, and inline script before publishing.
- **Progress and reasoning recovery**: `workMilestones` tracks real progress signals from
  successful receipts and widens the soft short-step reasoning window only when a new
  milestone exists; each stalled step recovers at most once, at most twice per turn, with
  persisted spend. `REASONING_RUNAWAY` causes are separated (step budget, repetition, hard
  budget, recovery spent).
- **Goal dependency planning**: `/goals` plans support `dependsOn` edges, blocked reasons,
  ready/waiting/blocked step projection, and replan detection via SQLite migration v124;
  approval and acceptance evidence stay version-bound.
- **Model quality and budgets**: Settings → Usage → Model quality summarizes turn outcomes
  from local events (single-model attribution, 7/30/all-day ranges); independent acceptance
  can load a local `eval:reliability` summary; evaluation metering adds gross total-token
  accounting with pre-request fitting.
- **Verified workflows**: `eval:continuity` runs a 106-step isolated scripted workflow with
  three checkpoint recoveries; `eval:reliability` adds scoped, long, and extended 8-task
  suites with independent external verifiers, optional bounded `--repair`, and public
  behavior probes (`--diagnose`) that never expose hidden verifier sources.
- **Workbench and reading**: answer outline navigation, table copy, focused code reader with
  line jump, side browser (host view on desktop, restricted iframe on web), workspace file
  search and diff review navigation with comments.
- **Subagent coordination**: `parallel_review` and `delivery_cycle` role workflows, explicit
  `dependsOn` batch members, and `mergeFindings` only for plan members; role models remain
  host-configured via `GUGO_SUBAGENT_ROLE_MODELS`.

### Changed

- Loop heuristics now cover adaptive step windows, request-owned deliverables, and
  scoped verification receipts; `s.d` dependency surface stays at 19 declared ports across
  all 14 phases.
- `config/models.capabilities.json` externalizes provider/model capability metadata used by
  the capability registry.
- Final answers that hand back source instead of delivering an artifact, or claim checks
  without matching receipts, are sent back through the bounded repair policies rather than
  accepted.

### Docs

- New guides: `ADAPTIVE_WORK_CYCLE.md`, `AGENT_EFFICIENCY.md`, `DELIVERY_FAST_PATH.md`,
  `GOAL_DEPENDENCIES.md`, `PROGRESS_RECOVERY.md`, `REASONING_RECOVERY.md`,
  `STUDIO_AND_EVIDENCE.md`, `VERIFIED_WORKFLOWS.md`.

## [0.11.76] - 2026-12-06

Unsigned Windows release (`0.11.76`). Carries major agent loop hardening, token-economy and tool
surface slimming, OS-level shell isolation, IDE/plugin/benchmark ecosystem upgrades, and a full
UI/UX refinement pass on top of `0.11.75`.

### Added

- **Shell isolation & security**: Windows Job Object sandboxing enabled by default (`auto` mode,
  process/memory limits), read-only `:ro` Docker bind mounts for read-only commands, and Ed25519
  signed remote plugin registry support with DNS pinning and zip-slip protection.
- **Runtime plugin coverage**: All 6 controllable plugin types can now be activated at runtime,
  alongside an official VS Code extension companion (`extensions/vscode-gugo`).
- **Public benchmark adapters**: Added provenance-enforced adapters and CLI scripts for
  Terminal-Bench 2.0 Harbor / 1.x tmux (`bench:terminal`), SWE-bench Verified (`bench:swebench`),
  and OfficeBench (`bench:office`).
- **UI productivity upgrades**: Added a 2×2 quick theme switcher (Light / White / Dark / System) in
  the lower-left account menu plus `/theme` command-palette cycling, instant recent conversations
  in `Ctrl+K` session search before typing a query, and a persistent Settings shortcut when the
  left sidebar is collapsed.

### Changed

- **Tool surface & token economy**: Slimmed conversational tool floor to 3 tools (`958 B`) and
  coding-turn tool schemas by `-41.8%` (`guided`) / `-35.7%` (`light`), plus GPT-5/6 and
  `o1`/`o3`/`o4` reasoning request compatibility (`max_completion_tokens` & temperature omission).
- **Agent loop simplification**: Reduced loop module count and dependency surface while preserving
  strict disk SHA-256 verification, cross-turn file indexing, subagent worktree isolation, and
  entropy/coverage-guarded reasoning early-stop protection.
- **UI & iconography polish**: Replaced the boxy bubble-plus glyph with crisp Lucide `SquarePen`
  for the primary "New chat" entry and `Plus` for project/section inline quick-create actions;
  unified the welcome brand mark with `BrandMark`; hid empty `Chat | Trace | Stats` tabs on new
  drafts; aligned header icon optical sizes (`16×16`) and composer toolbar controls (`0px` offset);
  switched attachment button to `Paperclip`; refined the scroll-to-bottom pill and message action
  bar.

### Fixed

- Fixed `ModelPicker` flashing red while loading model readiness and removed the phantom flex gap
  before the dropdown chevron on long provider prefixes.
- Reconciled `apply_patch *** Delete File:` and inline Python/Node scratch-file cleanup inside disk
  mutation verification to eliminate false-negative verification blocks.
- Isolated per-batch temp roots and tuned Windows test batch sizing for deterministic full-suite
  reproducibility on Node 22 LTS.

## [0.11.75] - 2026-10-17

Unsigned Windows release. It carries the model-context, task-list, terminal and interaction
hardening completed on top of 0.11.72.

### Changed

- The context ring is a continuous circle in every state; the popover now shows only the used
  percentage, used/window totals, progress bar and the system/tools/conversation rows. The visible
  approximation badge and the details disclosure are gone.
- Model context windows resolve from explicit settings, models.dev, the curated capability catalog,
  then the bundled models.dev snapshot. A custom Provider key still resolves by model id
  (`mimo-v2.6-flash` is covered at 1,048,576 tokens).
- The send/pause primary action uses the warm ink-soft surface instead of near-black. Empty input,
  directory approval, uploads and attachment-only steering explain why send is blocked; Stop stays
  independent.
- The conversation title no longer carries a leading bubble icon. The four header controls share a
  tight group with darker icons, preserving their names, order and positions.
- `web_search` is part of the initial read-only tool catalog, so ordinary lookup requests do not need
  a prior `search_tools` discovery step. Search configuration and the dedicated enable switch still
  control execution.
- The desktop terminal keeps its shell alive when the panel detaches, replays missed output, shows
  its actual starting folder, focuses on activation, supports copy/paste without taking Ctrl+C from
  SIGINT, and ends a shell only through an explicit two-step action or renderer reload/crash.
- `manage_todos` updates now publish into the header, plan card and an inline transcript list, with
  transcript fallback after reload.

### Fixed

- Embedded previews no longer become a focus overlay or inert the chat at narrow widths; Escape and
  IME composition are guarded in previews, directory approval, slash menus, plan cards and diff
  comments.
- Task-center selection clears stale details immediately and drops late responses; job SSE 401/403 is
  a terminal unauthorized state instead of an endless retry.

### Release notes

`v0.11.73` was tagged but published nothing: the review-evidence hash manifests were misread by
Gitleaks as credentials. `v0.11.74` published nothing: the Windows checkout converted the shipped
OFL to CRLF, and the coverage lane exposed a coverage-only environment key in the isolated Vite
worker. Both fixes are retained in Git history; the failed tags were not moved or reused.
`v0.11.75` is the release verified by the complete CI gate set and the workflow builder.

## [0.11.72] - 2026-10-08

Preparing 0.11.72. It carries everything since 0.11.69 — the model configuration rework
(`settings.yaml` as the one source, the models.dev catalogue, an OpenAI Responses adapter, import of
existing providers), the agent review fixes R1–R9, the preview zoom and file-type work — and a pass
that closes the verification bypasses and edge-path bugs a second review confirmed. The Windows
build remains explicitly unsigned through the version-bound `scripts/release/policy.json`.

`v0.11.70` (main commit `fe1363d`) stopped at the required-gates stage and published nothing: the
release bump left `PLUGIN_HOST_VERSION` at 0.11.69, which the offline capability eval and the runtime
compatibility jobs check, and the secret scan found a synthetic `sk-…` key in the new provider-import
test. 0.11.71 syncs the plugin host version, assembles that fixture key at runtime and excludes only
the exact historical finding. The tag is not moved or reused.

`v0.11.71` (main commit `8858fa7`) passed every required gate and built the installer, then failed in
the packaged-app smoke test's cleanup: `taskkill /F` returned before Windows released the killed
backend's `app.db`, and deleting the temp directory hit `EBUSY`. The app itself had started and
served. The cleanup now retries and only warns if the directory stays locked. Nothing was published
for `v0.11.71`.

### Fixed

- Verification could be talked around. A script named `probe_*.py`/`inspect_*.py` was always
  exploration, so after a verified edit the model could write one with file-writing code, run it,
  and finish: the run created no verification debt. A probe is now judged by what it is — a
  model-written script that can write files, or any command whose executor reports changed paths,
  creates debt like every other execution. Read-only probes stay exploration.
- Any non-empty `git diff` cleared the workspace sentinel (the debt of a command whose targets
  nobody can name), including a diff of an earlier, already verified edit, while the command's real
  output could be an untracked file no diff shows. A diff now verifies only the files it shows;
  `git status` (untracked included) turns the sentinel into the concrete changed files, and a clean
  status closes it.
- A read-back verified a write by path alone, so a write that "succeeded" but left the file
  truncated or replaced was verified by any read. `read_file` now reports the SHA-256 of the bytes on
  disk, and a write's debt clears only when the read-back finds the digest that write reported.
- A pause with a steering message still queued looped without bound, appending "已暂停。" and a
  checkpoint every pass. The queued message is now taken into the paused checkpoint (read on resume),
  and a pause never extends the turn more than a few passes.
- When the model budget ran out with the response that proposed a batch, only the first call ran
  and the rest were recorded as skipped forever, while the turn said the last batch ran. The batch
  now runs to the end; exhausting the tool budget mid-batch still stops it.
- A whitespace-only reply ended the turn as a normal completion with an empty answer. It is now an
  incomplete `empty_model_response`.
- A passing `pnpm test` could clear a failing `npm test`: package-script checks are now kept apart
  per package manager (`run_project_check`, which runs `npm run …`, still covers npm).
- The host's own fence on a changed automatic read-back was counted as a blocked read and disabled
  automatic verification of that file for the rest of the turn.
- Calls superseded by steering now report their completed row, so the trace has no gaps.
- Cron next-run computation no longer brute-forces every second for up to a year: an impossible
  schedule such as 30 February returns at once instead of blocking the event loop.
- Streaming usage is recorded once per response, so gateways that send cumulative usage on every
  chunk no longer multiply token and request accounting.
- SSE parsing follows the spec: a bare `data` line, comment lines and multi-line `data:` fields no
  longer kill the stream and discard its partial output.
- A preview renderer that throws while parsing an untrusted docx/xlsx/pptx now fails inside the
  pane, with retry, instead of unmounting the chat; images fit by height as well as width; the Word
  frame follows the app theme; file menus close on an outside click; more binary formats are
  recognised instead of shown as garbled text.
- The repeat-call guard no longer keeps a digest of every call a long turn makes.

### Security

- Host (non-sandboxed) Shell is refused by default when `AUTH_MODE` is multi-user, since every
  account would run commands as the server process. Use `SHELL_SANDBOX_MODE=docker`, or set
  `SHELL_ALLOW_HOST_IN_MULTI_USER=1` to accept host execution. Single-user local mode is unchanged.

## [0.11.69] - 2026-10-03

See the GitHub release notes for `v0.11.69` (the preview open-with submenu and responsive document
layout).

## [0.11.68] - 2026-10-02

0.11.68 carries the preview panel and its verification loop (unreleased since
0.11.66) and a pass over the agent's behaviour and the interface to bring both closer to Claude Code
and Codex. The Windows build remains explicitly unsigned through the version-bound
`scripts/release/policy.json`; verification of checksums and build provenance stays required.

`v0.11.67` (main commit `f48c948`) stopped at the required-gates stage: the production dependency
audit found advisories published after 0.11.66 shipped — `undici` 7.29.0, `fast-uri` 3.1.6 and `ajv`
8.17.1. 0.11.68 pins the patched releases within the same majors (`undici` 7.30.0, `fast-uri` 3.1.8,
`ajv` 8.20.0). The same run's Linux test job failed one session-search test that ran a real 100 ms
scan budget over 2012 rows on a loaded runner; that test is about owner and session scope, and now
runs its scan on a frozen clock. No Release or release assets were published for `v0.11.67`, and
the tag is not moved or reused.

### Added

- A preview panel that owns the dev server declared in `.gugo/launch.json`: argument-vector spawn with no shell, readiness from the declared pattern, tree kill on stop, a bounded log, and eight preview tools whose observations ride the edit that triggered them. The docked browser opens by itself when the server becomes ready.
- Refusing an approval can carry a note ("do it another way…"): the note is handed to the model with the refusal, so it changes course instead of starting over.
- Plan mode allows research the way Claude Code's does: web search, GET fetches and explore/plan subagents. A subagent started in plan mode is bound read-only, so it cannot write or run commands even with the general tool set.
- Subagents get `search_tools`: tools they are authorized for but rarely need are found on demand instead of shown up front, and every mounted tool still goes through the same approval gate. `load_skill` reaches subagents through the main agent's own activation and ownership check.
- The workbench's files tool (Ctrl+Alt+F) replaces the side chat; the task card shows only progress.
- A unified diff with folded context in the change review and diff previews, and a `+a −d` line count on the header's change chip; a progress ring with a `2/5` count on the task chip.
- The browser's address bar reads input the way a browser does: local hosts open over http, words become a search, and recent sites are one click away (Ctrl+L focuses it).
- Context-aware starter cards on the welcome page, a redesigned new-chat icon with Alt+N, a project glyph beside the conversation title, and long code blocks folded after 24 lines.

### Changed

- A refused tool call goes back to the model as its result instead of ending the turn. Each refusal costs one more model call; two consecutive refused rounds end the turn, and declining a check a write still needs ends it at once.
- The file tools' HTTP face carries only what the app itself uses — listing, reading and the terminal's shell — with exact path matching. Writing and editing files are model tools executed in-process behind the approval gate and have no HTTP route.
- Esc pauses a running turn from the composer; tool names, rejected arguments and authorization stops read as words in the trace, in both languages.

### Fixed

- A subagent's `git_log` and `git_blame` reach the Git history adapter instead of falling through as unknown tools.
- A turn whose last event was left non-terminal reports itself as interrupted instead of still running.
- Inline code no longer renders literal backticks; popovers above the composer no longer hide behind it; terminal transcripts normalize CRLF line endings.
- A file request written in a language the intent vocabulary cannot read is still offered the edit tools.

### Removed

- The unused standalone tool client under `src/lib/tools/` (its executors, spec builder and approval wrapper) and the tests that only exercised it. Model tool calls never went through it.

### Security

- Production dependencies move to patched releases within their majors: `undici` 7.30.0 (denial-of-service, response-splitting, cookie-disclosure and TLS-option advisories), `fast-uri` 3.1.8 (authority and host-confusion advisories) and `ajv` 8.20.0 (`$data` ReDoS). The two `image-size` advisories under `pptxgenjs` stay on their version-locked, expiring exceptions.

## [0.11.66] - 2026-09-28

Preparing 0.11.66. `v0.11.65` was published and is broken: it starts, then the main process
crashes with `ERR_MODULE_NOT_FOUND` for `desktop/updateErrors.js`. The 0.11.65 work split
`desktop/updateRuntime.js` into `desktop/updatePlan.js` and `desktop/updateErrors.js` and added
`desktop/terminalHost.js`, but `electron-builder.yml` packs desktop modules from an explicit list, so
the two new modules were never copied into `app.asar`. Install 0.11.66 over it; do not install
0.11.65.

The packaging guard missed it because it walked the entry import closure two levels deep and stopped:
`main.js -> updateSetup.js -> updateRuntime.js -> updateErrors.js` is the third. It now walks until
the set stops growing, and it fails on the 0.11.65 configuration — verified by removing each entry in
turn and watching it fail.

Earlier attempts, none of them moved or reused:


- `v0.11.62` (main commit `d353d78`) stopped at the required-gates stage: the offline capability eval
  requires the plugin host version to match the package version, a sync the bump left behind, and the
  test runner excludes that eval file — so the local suite could not catch it.
- `v0.11.63` (main commit `7d3afa5`) stopped at the same stage on a platform-bound test: the desktop
  terminal host's assertion compared the reported ConPTY metadata against a literal Windows build
  number, which no Linux runner can produce. The test now compares against the resolver's own answer
  for that platform.
- `v0.11.64` (main commit `93535cb`) passed every gate except the Windows test job, where the first
  background-process kill in that file raced the tree-kill worker's cold start and the store — by
  design — refused to call an unverified cleanup killed. Production warms that worker before it
  spawns anything it may have to kill; the test now does the same, and the offline eval is part of
  the verified-green line in every release commit.

No Release and no release assets were published for `v0.11.62`, `v0.11.63` or `v0.11.64`; 0.11.66
carries its own release verification.

This release carries the desktop browser and sidebar work, the real terminal, the conversation change
review, the experience-to-memory pipeline, and the Git workbench's commit and push actions. The
Windows build remains explicitly unsigned through the version-bound `scripts/release/policy.json`;
verification of checksums and build provenance stays required.

### Added

- A real terminal in the desktop app: `node-pty` and xterm in the workbench's terminal tab, one shell per panel, opened in the project the reader selected, with the whole process tree released when the panel closes or the app quits. The web build keeps its command console.
- A docked Chromium browser beside the conversation in the desktop app, with an http(s)/loopback-only URL policy, a hardened partition that denies every permission request, reviewed external opens, and an honest iframe fallback elsewhere.
- The conversation's change review: a header indicator and a read-only panel listing the files this session's tool calls changed, with the executor's per-file line counts, the recorded edits behind them, and no commit or push action anywhere in it.
- An experience pipeline: the agent records episodes to `.agent/experience.md` while it works; once the journal has earned it, one model call generalizes the entries into long-term memory, project memory and skill proposals, each item citing the entries it came from; consumed entries move to `experience.archive.md`.
- One-click installation of a proposed skill from the memory page, through the validated skill-pack path, recording on the proposal which skill it became.
- Commit and push on the Git workbench page: choose files, write the message, commit; pushing stays a separate, deliberate press.
- Local model context windows are discovered from the endpoint itself (LM Studio's own catalog), so compaction follows the window the server is actually serving instead of a conservative default.
- A local usage report with its own routes and settings panel.
- Semantic code search over a JavaScript/TypeScript symbol index, and Git history tools for the agent.
- DOCX preview in the direct file preview, and a desktop-only "open in default app / show in folder" menu for local files.

### Changed

- Token estimation charges Han characters at a tokenizer's real rate, shared by the compaction planner and the interface's context meter, instead of one token per character. Chinese conversations are no longer over-estimated by roughly half, which was refusing requests the endpoint had already been serving.
- The workbench panel is a row with its tool switch in the header; the removed files and Git tabs live on as the panel's front door and the full Git page.

### Fixed

- The attachment budget guard's refusal is recoverable: it is classified as a context-length overflow, so the existing bounded compaction summarizes and retries instead of failing the whole turn.
- A killed terminal session releases its process tree on Windows and always releases the pty, so a build started in the shell cannot outlive the panel holding file locks.
- The updater keeps only the pending installer it is about to run, instead of accumulating every version it has ever downloaded.
- Goal plan schema repair (v121) adds the columns the plan features need to databases created before them.

### Security

- Local files are never rendered through the embedded browser: it refuses any non-http(s) URL, and the preview pane's open/reveal actions go through the signed desktop file-action path with the app's own fingerprint check.

## [0.11.54] - 2026-09-06

### Added

- Added an Acorn-based function-complexity audit and a CI gate that rejects every genuine server function over 150 lines while retaining explicit low-density declarative exclusions.

### Changed

- Split all 122 genuine oversized server functions into focused execution, recovery, persistence, routing, lifecycle, plugin, artifact, and verification stages without weakening ownership, CAS, fencing, checkpoint, or fail-closed boundaries.
- Hardened durable Agent Event delivery with bounded exponential backoff, jitter, poison-event quarantine, consumer disablement, and retention-safe shutdown behavior.
- Made task-verification retry and diagnostic limits configurable while retaining bounded production-audit timeouts.

### Fixed

- Kept new chats outside projects and prevented background catalog, authentication, cross-tab, and deletion synchronization from navigating blank drafts into existing conversations.
- Accepted persisted browser-turn locales, retried stale local-token authorization safely with the same Turn ID, and removed the real web-send `INVALID_TURN_REQUEST` failure.
- Prevented read-only PowerShell byte inspection from creating false mutation-verification debt and added self-healing for affected historical checkpoints.

## [0.11.53] - 2026-09-03

### Fixed

- Packed `desktop/mainWindowSecurity.js` and `desktop/updateSetup.js` into the production desktop `app.asar`; `main.js` imported them but the explicit electron-builder `files` list omitted them, which crashed the installed app with `ERR_MODULE_NOT_FOUND` at main-process startup.
- Added a regression guard that derives the desktop entry import closure and asserts every local module (desktop, shared, and server) is included by electron-builder `files`/globs.

## [0.11.52] - 2026-09-03

### Added

- Incremental static contract types derived from authoritative Turn Event Zod schemas and kernel port factories, enforced by an unconditional cross-platform CI typecheck.
- `ManagedAttachmentGovernancePort v1` for owner-scoped user-data clear preview, staging, rollback, recovery, and cleanup.

### Changed

- Split the monolithic Job runtime tick into focused wake, claim, preparation, completion, and step-execution runtimes.
- Reduced the runtime plugin registry to a bounded composition host by extracting lifecycle policy and plugin-context projection.
- Moved atomic attachment binder selection into the concrete SQLite adapter while preserving one turn-start transaction.
- Retired all remaining kernel transition rows and closed `DEBT-ARCH-002` and `DEBT-TYPE-001`.

## [0.11.51] - 2026-09-03

### Security

- Scoped durable Agent Event subscriptions to the host-authenticated owner so plugins cannot receive another user's conversation, reasoning, tool, or local-file event payloads.
- Persistently disabled abandoned durable consumers after their drain deadline so inactive subscriptions cannot pin the global retention watermark indefinitely.
- Added schema v115; ownerless v114 durable subscription cursors and DLQ records are discarded fail-closed and recreated under the local owner during plugin restore.

## [0.11.50] - 2026-08-31

### Added

- Task-verification repair state, CLI-aware check profiles, and regression coverage for incomplete, interrupted, resumed, and concurrent execution paths.
- Structured terminal diagnostics and verified file-receipt projections across the API, WebSocket replay, CLI, chat, and task-run interfaces.

### Changed

- Made completion, retry, checkpoint, lease, and terminal-outcome transitions authoritative and fenced so stale or parallel workers cannot overwrite newer evidence.
- Preserved actionable reason codes, missing requirements, retry evidence, and partial-delivery status through persistence, recovery, and session hydration.

### Fixed

- Prevented ambiguous verification state, failed checks, invalid final answers, and missing terminal evidence from being reported as successful completion.
- Kept incomplete work recoverable and clearly identified why execution stopped, what remains, and which saved files are still available.

## [0.11.49] - 2026-08-31

### Added

- Sandboxed `run_code` execution and LSP tools with model-visible capability gating, per-call approval, permission checks, rate limits, cancellation, and audit records.
- Evidence-backed final-answer review so a turn cannot claim completion when its answer disagrees with verified files, checks, or other host evidence.
- A centralized outbound-network guard with DNS pinning, redirect revalidation, private/metadata address blocking, and bounded response reads across connectors and model integrations.
- Native model-provider adapters, runtime plugin definitions, social-bridge outbound delivery, and bounded subagent batches.
- An opt-in, signature-verified Codex CLI app-server bridge with a guarded `codex_models` consumer for the fixed `model/list` RPC.
- A production CLI with structured output, cancellation, project selection, and documented command behavior.
- Task-level offline eval suites for code mode, final-answer evidence, outbound networking, LSP, native providers, and the Codex app-server bridge.
- Task-level test, lint, build, check, and typecheck repair feedback that blocks premature completion, survives checkpoints, and stops with the final diagnostic after a bounded number of repair rounds.

### Changed

- Made the Codex app-server strictly opt-in and sanitized its child environment, startup lifecycle, cancellation semantics, handshake deadline, and public diagnostics.
- Consolidated every oversized-source exception into `docs/DEBT.md`; the code-debt gate now derives its ceilings from that register and rejects missing or duplicate entries.
- Extended offline-eval coverage enforcement to the exact set of all 13 suites, including minimum scenario and category requirements.
- Moved terminal failure, interruption, and incomplete-turn presentation to stable reason codes with client-side localization and actionable missing-requirement details.
- Hardened the Windows release pipeline with mandatory signing verification, immutable draft publication, checksums, attestations, and package-version consistency checks.
- Replaced GitHub CLI release publication with direct REST and Release Upload API calls that verify remote asset names and sizes before publishing an immutable draft.
- Enabled retained-reasoning replay by default for compatible OpenAI-style providers while keeping Anthropic and Gemini behavior unchanged.
- Made compaction-fidelity and task-verification-repair evals mandatory in the complete release gate.
- Extracted Turn policy/evidence projection and user-data record traversal into focused modules, ratcheting both oversized-file ceilings downward.

### Fixed

- Prevented completed files from masking an unfinished task and required terminal turns to explain why work stopped and what remains.
- Removed sensitive cursor and model-content fields from generic Agent-loop audit persistence.
- Kept app-server readiness accurate during disposal and prevented one cancelled startup waiter from aborting other active waiters.
- Prevented parallel failing verification checks from consuming multiple repair rounds before the model can respond.
- Gated Windows commands behind Job Object attachment, preserved identity-safe cleanup for late-bound descendants, and separated startup, isolation, and cleanup failures without leaking desktop runtime environment variables.

## [0.11.48] - 2026-08-26

### Added

- Shell network-egress policy tier (P2 sandbox ladder step 1) with deny mode and tool-audit logging.
- DEBT.md architecture-debt registry with evidence, exit criteria, and verification per item.
- Offline eval suites: shell-guard red-team and compaction-fidelity.
- Expanded MCP preset baseline (GitHub, Brave Search, Slack, PostgreSQL, Puppeteer) and official skill presets.
- shared/turnEvidenceText to strip legacy server-side dirty data persisted by older builds.

### Changed

- Closed DEBT-I18N-001: assistant content carries only model output; server-side failure/cancel/block text uses stable codes with client-side i18n (5 languages).
- turn.blocked stepLabel now renders from recoveryKind via localized chatMessages keys instead of server-embedded text.
- mediaModelService outbound routes through fetchSafeOutbound with response throttling and base64 pre-check.
- runtimeStoragePath blocks Windows reserved device names (NUL/CON/COM1..., trailing dots/spaces, ADS, drive-relative paths).
- Narrow-port runtime extractions: turnResumeRuntime, turnCanaryOutcomeRuntime, canonicalStreamToolCalls.

### Fixed

- normalizeTurnFailure CJK-sniff bug that silently dropped non-Chinese hints.
- artifactDownloadPreview test cleanup EPERM on Windows (best-effort removal).
- Restored callStreamingModelWithTools JSDoc dropped during extraction.
- UI readability 12px gate; web-search panel hardcoded hex migrated to design tokens.

## [0.11.47] - 2026-08-25

### Fixed

- Stopped failed-turn continuation from looping when a checkpoint is missing or a retry cannot make progress; terminal failures now remain terminal and explain the real blocker.
- Restored normal-permission execution after inline approvals, including writable directory grants and Shell/file operations that previously worked only in bypass mode.
- Recovered ordinary desktop chat sending when a saved default output directory has been removed or disconnected by migrating to a writable Gugo default workspace; explicitly selected missing projects still fail clearly.
- Accepted verified PDF and other binary outputs produced by Shell as completed deliverables instead of incorrectly requiring a second generator call.
- Switched desktop development startup to Vite's native config loader to prevent `Vite module runner has been closed` failures.

## [0.11.46] - 2026-08-25

### Fixed

- Made Windows test timeouts terminate the complete descendant process tree so CI and Release jobs cannot remain stuck behind inherited worker handles.

## [0.11.45] - 2026-08-25

### Fixed

- Prevented Windows CI and release validation from hanging indefinitely by running tests in bounded batches with explicit per-process timeouts and progress reporting.

## [0.11.44] - 2026-08-25

### Fixed

- Kept offline Agent execution limits strict while giving isolated workers enough bounded cold-start time on Windows CI.

## [0.11.43] - 2026-08-25

### Fixed

- Made the social-bridge release test deterministic when user and Agent messages share the same millisecond timestamp.

## [0.11.42] - 2026-08-25

### Fixed

- Restored desktop chat sending when the initial Turn acknowledgement is lost, bounded recovery retries, and released blocked send state with an actionable error.
- Synchronized the desktop package and plugin host versions so the packaged backend starts reliably.

### Changed

- Increased project and history text size in the left rail for more comfortable reading.

## [0.11.40] - 2026-08-24

### Added

- Added native project-folder selection and project-scoped conversation entry points while preserving the default workspace for ordinary chats.
- Added compact, inspectable execution traces for reasoning, tool calls, file operations, and retained local outputs.

### Changed

- Refined the main chat, timeline, model picker, context usage panel, settings, and MCP surfaces with a denser Codex-inspired layout and softer spacing.
- Delayed normal and project conversation creation until the first message is accepted, and collapsed execution details automatically after completion.
- Simplified BYOK model configuration and aligned model capability metadata, including the MiMo 1M context window.

### Fixed

- Fixed project creation, model configuration persistence, local file links, project workspace isolation, and resumable turn state recovery.
- Fixed completed Office and other binary deliverables being rejected because they could not be read back as plain text.
- Replaced generic incomplete-task loops with terminal results that identify the exact blocked tool, step, error code, reason, and recovery action.
- Added an opt-in, bounded self-evolution workflow that automatically derives improvements from local evidence, verifies them independently, and stops or rolls back on failed gates.

## [0.11.39] - 2026-08-24

### Added

- Added plugin API 1.1 read-only Agent Event subscriptions with exact manifest declarations, shared `turn.event` v1 envelopes, detached deep-frozen payloads, per-consumer ordered delivery, listener failure isolation, and unload draining.

### Changed

- Published live Agent Events only after durable persistence succeeds and only from authoritative stored-event or complete batch receipts; custom v6 writers without verifiable per-entry receipts now safely omit deferred live delivery instead of presenting request snapshots as committed facts.
- Scoped Store/emitter duplicate suppression by user while keeping user identity outside the plugin envelope, and unified checkpoint privacy projection across realtime transports and plugin observers.
- Documented Agent Events v1 as a best-effort, process-local, post-commit observer without durable replay, exactly-once, cross-process, or crash-recovery guarantees.

### Fixed

- Prevented transaction rollback, idempotent retry, concurrent failed-retry losers, and deferred write-behind paths from emitting premature, duplicate, or non-authoritative Agent Events.
- Prevented identical event coordinates owned by different users from suppressing one another in the process-local live feed.

## [0.11.38] - 2026-08-24

### Added

- Added a local-first BYOK model setup path for endpoint URLs, model names, optional API keys, custom headers, and provider-backed model discovery without introducing platform billing or paid feature gates.
- Added actionable model-readiness guidance in chat and the model picker so an unconfigured runtime leads users directly to settings instead of emitting backend environment-variable diagnostics.

### Changed

- Moved model readiness ahead of chat mutation: an unconfigured or stale provider no longer creates a session, message, or turn, clears the draft, starts an elapsed-time counter, or reports a misleading zero-second completion.
- Made the server authoritative for provider deletion, disabling, switching, and configuration drift, with expired local credentials refreshed only for safe read-only preflight requests.
- Split runtime plugin tool, prompt, and event contribution registries into focused leaf components while retaining capability ownership until failed activation cleanup can be retried.

### Fixed

- Preserved drafts and attachments until the server acknowledges a turn, retained attachments added during the request, avoided deleting same-ID attachments whose content changed, and isolated acknowledgements from later conversation switches.
- Prevented automatic replay of turn-creation POST requests after authentication failures while allowing safe model-readiness recovery.
- Persisted turn events through atomic event batches so checkpoints and externally visible events cannot diverge after partial writes.
- Corrected plugin activation rollback, exact event revocation, and retryable cleanup-debt handling so successfully revoked contributions are not reported as failed by stale cleanup errors.
- Prevented IME composition Enter events from sending a message prematurely.

## [0.11.37] - 2026-08-24

### Fixed

- Updated the checkpoint performance guard to seed the required `turn.started` event and compare the Harness barrier with the direct atomic persistence path, preserving fail-closed event sequencing while restoring the release gate.

## [0.11.36] - 2026-08-24

### Fixed

- Made the idle shell-session cleanup regression gate wait through the full production shutdown grace period, eliminating deterministic timeout races under instrumented Linux CI without shortening process cleanup safety.

## [0.11.35] - 2026-08-24

### Fixed

- Hardened artifact publication cleanup against pathname replacement and ABA races while preserving files whose ownership cannot be proven.
- Accepted equivalent Windows long and 8.3 path aliases for trusted runtime configuration and plugin roots while continuing to reject symbolic-link and junction ancestry.
- Repaired cross-platform release gates for explicit-ref secret scanning, Node 20 UI tests, Windows static assets, provider fixtures, and runtime recovery checks.

## [0.11.34] - 2026-08-24

### Fixed

- Synchronized the plugin host compatibility version with package metadata so offline capability evaluation, coverage, and release CI no longer fail during module loading.

## [0.11.33] - 2026-08-23

### Fixed

- Fixed artifact intent denial so explicit “not generating images” phrases (不是让你生成图片 / 并非要生成图片) and existing-image reuse (调用现有图片) no longer unlock generate_image, and mode/view state descriptions (改为摩天轮，图片就竖起来) are no longer treated as image creation requests.
- Local HTML preview now collects media declared in JS array literals (for example `var images = ['a.jpg']`), so JS-driven galleries render their same-directory images through the preview ticket instead of failing to load them.
- Raised `ink-ghost` to WCAG AA contrast in the light, white, and dark themes, added it to the visual contrast gate, and switched the small session-list hint to `ink-fade`.
- Added a runtime transformer plugin management list (enable/disable/reload) under Settings → Plugins with local-owner and loopback gating feedback.
- Fixed local path preflight to truncate known file extensions when task text follows a path without a separator, so authorization prompts no longer show a combined bogus path (PATH_NOT_FOUND).
- Removed the mandatory written justification for switching to “bypass all” approval mode; the existing risk-confirmation dialog is now sufficient, and the mode history records an empty justification.

### Added

- Added a shared immutable plugin manifest envelope for runtime and trusted build-time UI plugins, with exact UI contribution declarations and dependency-aware unload protection.
- Enforced runtime plugin contribution declarations as a fail-closed permission boundary for tools, loop events, services, and model providers.
- Added a local-owner-only, versioned runtime plugin inventory exposing pure JSON manifests and lifecycle metadata across the server/renderer boundary.
- Added sandbox-preflighted transformer reloads that atomically switch source for new calls while preserving the active tool and old source on validation failure.
- Added a user-scoped, append-only self-evolution evidence corpus for explicit feedback and whitelisted structured Reviewer verdicts, without any automatic mutation path.
- Added deterministic self-evolution dataset curation with secret/path redaction, content deduplication, rule-versioned failure clusters, stable fingerprints, and reversible user-scoped exclusions.
- Added no-tool self-evolution candidate generation that stores inert, user-scoped prompt/plugin/config proposals with curated provenance and no apply or install path.
- Added immutable prompt replay suites that run baseline and candidate instructions against identical sanitized cases, fixed models, and fixed parameters without tools or evaluation authority.
- Added independent replay evaluation with host-computed quality, safety, latency, and cost gates that cannot pass with missing evidence and grants no approval authority.
- Added immutable local-owner human decisions bound to candidate, replay, evaluation, and rollback fingerprints, without applying or installing candidates.
- Added local-owner-only prompt canaries for approved workspace-instruction candidates, restricted to explicit chat sessions and deterministic 1–10% traffic, with per-turn baseline revalidation and append-only assignments/outcomes.
- Added immutable pre-start canary rollback policies and deterministic automatic rollback on predeclared reliability, latency, or fully measured provider-cost regressions, without rewriting workspace instructions or exposing a manual rollback endpoint.
- Added manifest-gated trusted runtime prompt-context contributions with fixed additive ordering, frozen metadata-only scope, strict count/byte budgets, fail-open auditing, reversible lifecycle, and no disk-transformer access.
- Added lifecycle-aware runtime service invocation and a trusted veto-only task review guard that can downgrade but never upgrade core Reviewer verdicts, preserves host evidence, and fails closed when an active guard malfunctions.
- Added a trusted task plan guard that can only require the existing durable human approval gate, cannot rewrite plans or cancel stricter host policy, and closes retry/manual-completion approval bypasses.
- Restricted tool events so `event:pre-tool` can replace only args on an isolated call copy and `event:post-tool` receives only an immutable outcome snapshot, preserving host-owned identity, checkpoint, registration, idempotency, validation, approval, audit, and result boundaries.
- Converted pre-step, compaction, and turn-stopping events to fail-open immutable observers with metadata-only context, preventing event declarations from bypassing exact prompt/tool contributions or rewriting host terminal and recovery state.
- Replaced raw runtime service lookup with lifecycle-aware invocation, declared provider dependencies, own-method dispatch, and bounded immutable data snapshots so stale consumers and service results cannot leak process capabilities.
- Fenced runtime model-provider adapters behind own synchronous methods and plugin callback accounting, preventing stale request/stream snapshots from executing plugin code after unload.
- Isolated runtime model-provider arguments and results as bounded plain data, with wrapper-owned opaque stream state tokens that reject capability leakage and forged state.
- Isolated runtime plugin tool invocations behind frozen plain-data arguments/results, metadata-only execution context, and callback-scoped cancellation signals without exposing raw Job, Step, budget, or approval objects.
- Kept runtime plugin tool result traversal and thrown-value sanitization inside lifecycle callback accounting, exporting only detached non-retryable errors without accessor, cause, stack, or object identity leakage.
- Snapshotted runtime service methods at registration and fenced service result/error completion inside provider callback accounting, preventing method swaps, Proxy traps, raw causes, and retry control from escaping the lifecycle boundary.
- Isolated runtime event inputs/results/errors inside lifecycle accounting, hid and restored model-request capabilities, projected request failures as metadata only, and discarded observer return capabilities.
- Kept runtime model-provider thenable checks, result/state snapshots, shape validation, and thrown-value sanitization inside synchronous lifecycle accounting, exporting only detached non-retryable errors.
- Fenced runtime prompt thenable checks, text normalization, block-size validation, and thrown-value sanitization inside synchronous lifecycle accounting while preserving fail-open auditing.
- Added lifecycle cleanup scoping so uninstall and setup-rollback disposers fail fast instead of deadlocking when they await self-unregister or registry shutdown.
- Snapshotted disposer own methods at registration and detached cleanup failures inside lifecycle accounting, preventing accessor, prototype, method-swap, cause, retry, and error-identity leakage.
- Scoped plugin setup completion and returned-effect registration inside installation accounting, failing fast on self-waits and exporting only detached non-retryable setup errors.
- Snapshotted runtime tool and prompt contribution definitions from own data properties, rejecting getter/prototype callbacks and registration-time method or schema swaps.
- Hardened the shared runtime/UI plugin manifest envelope to own data properties and dense string arrays, preventing getter, prototype, sparse-array, and post-registration mutation influence.
- Isolated runtime plugin context config and audit payloads as bounded deeply frozen plain data, preventing host-reference, accessor, capability, and post-emission mutation leakage.
- Removed the unused Job/Step loop-binding context channel and snapshotted loop event-bus own methods, preventing getter, prototype, method-swap, and host-reference leakage.
- Froze detached runtime plugin inventory snapshots and stopped registry query identifiers from executing object coercion callbacks.
- Snapshotted runtime prompt render scope from own string data properties and dense skill ID arrays, rejecting getter, prototype, sparse-array, and coercion callbacks before renderer execution.
- Snapshotted runtime registry host adapters from constructor option own data properties, preventing getter, prototype, and post-construction method-swap influence.
- Snapshotted trusted UI contribution definitions and dense input/tool-name arrays once before manifest validation and installation, preventing accessor, prototype, method-swap, sparse-array, and TOCTOU influence.
- Hardened trusted UI registry queries to accept only real strings and return frozen plugin lists, preventing object-coercion callbacks and caller-side list mutation.
- Snapshotted runtime plugin plain-data and tool-schema array lengths from own descriptors, preventing Proxy property-read execution and post-descriptor length TOCTOU.
- Hardened setup/disposer effect collections to dense own-data arrays and intrinsic Set traversal, rejecting accessor, prototype, sparse, iterator-override, and cyclic collection influence.
- Made runtime service argument lists fail closed when they are not real arrays, preventing silent empty-argument execution and object coercion/iterator callbacks.
- Made plugin effect-batch registration validate fully before committing, preventing caught definition failures from leaving partial cleanup prefixes.
- Bounded plugin effect collections to 32 levels, 8192 traversal nodes, and 4096 disposers, failing closed before cleanup registration on oversized input.
- Moved runtime model-provider required-method and stream-group validation into the wrapper, preventing custom host adapters from registering incomplete or accessor/prototype-backed definitions.
- Hardened runtime plugin tool cancellation bridging with AbortSignal/EventTarget intrinsics and Proxy fail-safe rejection, preventing host-signal traps or overridden methods from executing before callbacks.
- Replaced sync callback thenable assimilation with own-descriptor detection and native-Promise-only rejection handling, preventing custom `then()` code from escaping lifecycle accounting.
- Replaced plugin effect `instanceof Set` checks with intrinsic Set brand validation, preventing Proxy `getPrototypeOf` traps and iterator substitution during cleanup registration.
- Hardened model-provider and endpoint kind registration/query boundaries to require real strings, preventing object coercion before registry reads or state changes.
- Isolated trusted UI registry notifications with fixed listener batches, preventing observer exceptions or subscription mutation from changing contribution lifecycle outcomes.
- Consumed native Promise rejections from UI registry observers without assimilating custom thenables, preventing unhandled async notification failures or deferred plugin code execution.
- Detached visible-contribution revocation failures before audit and aggregation, preventing raw error identity, accessors, causes, stacks, or retry claims from crossing plugin cleanup boundaries.
- Moved visible-contribution revocation into a coalesced async cleanup scope, preserving immediate visibility removal while preventing delayed self-unregister/shutdown completion cycles.
- Marked visible cleanup completions as consumed before generic disposal, ensuring custom cleanup thenables and failures execute and aggregate exactly once.
- Made multi-loop event registration rollback exhaustive, ensuring one failing binding disposer cannot leave listeners attached to other loop instances.
- Added compensating `off()` cleanup when loop `on()` mutates before throwing or returning an invalid disposer, preventing untracked listener leaks.
- Enforced synchronous loop event cleanup completion, consuming native Promise rejections without assimilating custom thenables or traversing Proxy results.
- Reserved built-in endpoint kinds against generic and runtime plugin adapter replacement, preventing mixed host/custom build, parse, and stream execution.
- Hardened runtime tool execution-context, job, and step metadata reads to ignore Proxy or uninspectable containers before plugin callback accounting.
- Rejected Proxy prompt-scope inputs and skill arrays before descriptor traversal, preventing pre-render trap execution.
- Hardened transformer sandbox definitions and capability snapshots against accessors, Proxy traps, overridden array methods, and source coercion.
- Snapshotted bounded transformer input before worker creation, rejecting getters, capabilities, cycles, special prototypes, and nested Proxy values without trap execution.
- Snapshotted bounded transformer output inside the worker and detached thrown-value errors without Promise/thenable assimilation, getter execution, Proxy traversal, or object coercion.
- Hardened transformer sandbox invocation options against accessors, inherited fields, Proxy traps, resource-value coercion, and caller-controlled validate-only mode.
- Enforced the 512 KiB transformer source ceiling inside the sandbox for inline and regular-file sources, including stat-to-read growth detection.
- Cut the transformer VM prototype chain so constructor-based escapes stay inside the context realm and cannot read worker process, environment, or module capabilities.

## [0.11.31] - 2026-08-20

### Added

- Added a model-isolated terminal Reviewer with auditable verdicts and strict fail-closed enforcement when independent review cannot be proven.
- Added semantic UI roles for accent contrast, focus, danger, warning, running, and success, with WCAG contrast and text-size regression gates.
- Added an explicit, fail-closed HTTPS image-origin allowlist for managed and local HTML side previews without enabling remote scripts, styles, frames, forms, or network APIs.

### Changed

- Moved host focus and status styling away from the customizable brand accent and automatically select a WCAG-compliant foreground for accent backgrounds.
- Preflight capability-scoped HTML preview tickets with same-origin HEAD requests before mounting iframe content.
- Bundled a version-locked, platform-specific ripgrep executable for code search instead of depending on host package managers.

### Fixed

- Automatically revoke and reissue one expired, evicted, or failed HTML preview ticket while preventing late results from a previous tab from replacing the current preview.
- Prevented iframe `load` events from treating 401, 403, 404, or 5xx server error documents as successful artifact or local-file previews.

## [0.11.29] - 2026-08-19

### Changed

- Replaced account credentials in channel and notification event streams with short-lived, one-time, stream-scoped tickets and safe reconnect reconciliation.
- Made right-sidebar file tabs preserve and upgrade retained or verified local outputs across cancellation, restart, and session snapshot races.
- Loaded managed and local HTML through scoped preview sessions so relative images, styles, fonts, media, and nested pages render without exposing account tokens.

### Fixed

- Kept delivered local files available after interrupted turns and runtime restarts while deduplicating repeated receipts and cross-turn tool-call identifiers.
- Made the sidebar reliably open images, audio, video, PDF, Office, text, Markdown, data, code, and HTML files with retry and original-file fallbacks.
- Prevented query-authenticated HTML attachment previews from executing scripts, submitting forms, or exfiltrating credentials.

## [0.11.28] - 2026-08-19

### Added

- Added owner-scoped local runtime plugin lifecycle controls with persisted enablement, startup restoration, serialized state changes, and sandboxed transformer tool registration.
- Added unified right-side previews for current attachments and delivered files across images, audio, video, PDF, text, code, Markdown, and Office formats.

### Changed

- Added authenticated HEAD and byte-range attachment responses so local audio and video previews support normal browser seeking while remaining user-isolated.
- Kept HTML and SVG attachments download-only by default, with explicit sandboxed inline preview responses protected by restrictive content headers.

### Fixed

- Hardened Windows credential-key ACL replacement so stale explicit grants are removed before access is limited to the current OS user.
- Required differential-update blockmaps before publishing a Windows release, preventing incomplete updater asset sets.
- Made fetch-backed file preview failures recoverable in place with a real retry and an original-file fallback.

## [0.11.27] - 2026-08-19

### Added

- Added supervised MCP reconnection with bounded backoff, user-scoped live tool registration, and connection-state events.
- Added resumable desktop updates with verified range downloads, differential blockmaps, retained partial progress, and safe full-download fallback.
- Added reusable persistent Shell sessions with isolated working directories, serialized commands, interruption recovery, and idle cleanup.
- Added user-scoped session forks with durable lineage, fresh message identities, a depth-five limit, and a compact context-menu action.
- Added exact scheduled-task grants and durable job provenance for approved Shell and external targets.
- Added extensible model-provider and preview-renderer registries plus an immutable outbound-message privacy boundary.

### Changed

- Buffered high-frequency turn events behind durability barriers and recorded exhausted writes for later diagnosis.
- Made managed HTML previews owner-scoped, time-limited, same-origin, read-only, and restricted to declared assets.
- Cached workspace instructions safely and kept the responsive chat and workbench layout usable on narrower windows.
- Kept the composer free of shortcut hints and the conversation history flat, with session forks available only from the context menu.

### Fixed

- Prevented local HTML repair turns and existing media transformations from being redirected to unrelated image generation.
- Kept custom provider response adapters bound to in-flight requests even after plugin unload.
- Kept verified local file edits available after later managed-artifact failures without exposing drafts.
- Restricted task grants to explicit supported tools and exact safe targets while preserving approval requirements for local writes.

## [0.11.26] - 2026-08-19

### Added

- Added a reversible runtime plugin lifecycle for tools, events, and services, including dependency checks, failed-install rollback, asynchronous cancellation, and graceful shutdown.
- Added automatic, user-scoped runtime plugin discovery to interactive turns and background jobs.

### Fixed

- Bound dynamic tool schemas, approvals, checkpoints, and execution to one immutable plugin registration so a same-name hot swap cannot execute the replacement plugin for an older call.
- Prevented runtime plugins from shadowing reserved server tools, forging tenant scope, or inheriting name-only approval grants and risk overrides.

## [0.11.25] - 2026-08-19

### Changed

- Restored the left conversation history to a compact one-line list while preserving pinned/recent ordering, search, collapse, and session actions.

### Fixed

- Removed the input-history and Enter/Shift+Enter shortcut hint from the chat composer without changing keyboard navigation or send behavior.

## [0.11.24] - 2026-08-19

### Added

- Added a headless `gugo run` entry point with piped prompts, resumable turns, durable lease recovery, JSONL output, and fail-closed non-interactive approvals.
- Added project trust management, declared tool-risk metadata, full-stage redacted tool auditing, and durable inbox approval for permission escalation.
- Added a shared extensible tool-loop entry point with waterfall events, atomic pre-side-effect checkpoints, and benchmarked recovery paths.

### Changed

- Centralized tool schemas and runtime execution primitives so Chat, Jobs, Turns, CLI, and nested agents share the same validation and lifecycle behavior.
- Split loop responsibilities into focused modules for context, guards, steering, checkpoints, events, runtime state, and tool execution.
- Refined the conversation workspace with neutral colors, clearer Chinese typography, calmer code and tool labels, roomier navigation, and consistent depth and rounding.

### Fixed

- Distinguished artifact edits from new artifact generation, preventing repair prompts from forcing unrelated generators or entering retry loops.
- Made composer history navigation respect multiline editing boundaries and clearly expose its active state and preference.
- Hardened read-only Shell detection with exact argument prefixes and unconditional metacharacter rejection.
- Added scheduler catch-up and overlap protection, balanced compaction boundaries, atomic checkpoint persistence, and resumable post-compaction tool rounds.
- Versioned and validated WebSocket frames while rejecting malformed input without logging raw payloads.
- Kept permission widening pending until durable approval, rejected editable or stale escalation requests, and applied tightening immediately.

## [0.11.18] - 2026-08-17

### Changed

- Made verified local HTML previews load their adjacent images, stylesheets, scripts, fonts, media, and nested resources through a short-lived, owner-scoped preview session.
- Made Agents reopen and validate final local HTML files, automatically repair broken or undecodable dependencies, and continue the same tool loop before claiming completion.

### Fixed

- Matched right-sidebar website rendering with opening the same file directly, including relative background images and linked assets.
- Prevented historical HTML files from being mistaken for the current turn's deliverable and triggering unnecessary recovery calls.
- Kept preview capability tickets out of account-auth URLs and request logs while blocking traversal, symlink escape, cross-user access, and revoked grants.

## [0.11.17] - 2026-08-17

### Changed

- Restored the settings page to separate, directly navigable modules on desktop and narrow screens.
- Made file-producing Agents diagnose failed calls, force the correct generator, resume from checkpoints, and retry within a bounded recovery loop instead of ending with code snippets or internal errors.
- Made subagents preserve paused, interrupted, incomplete, and budget-exhausted terminal states, with durable same-run checkpoint recovery that does not replay completed tools.

### Fixed

- Prevented failed, interrupted, or unverified artifacts from appearing as deliverable links or right-sidebar files.
- Added real pixel, PDF page-tree, and Office package validation before publication, including HTML gallery checks that require every requested image to be visible and decodable.
- Made multi-page PDF rendering transactional so a later invalid page rolls back the entire batch and a retry cannot leave duplicate files.
- Replaced internal model/tool failure text with safe progress summaries while preserving verified work for continuation.

## [0.11.16] - 2026-08-17

### Added

- Added owner-scoped media bundles for managed HTML artifacts so existing local images, audio, and video render in previews and export as a self-contained offline HTML file without exposing disk paths.

### Changed

- Unified Agent artifact routing across HTML, images, PDF, PowerPoint, Word, and Excel for create, in-place replacement, copy, conversion, and input-only intents.
- Required file tasks to complete through the matching tool and verified file delivery instead of returning code snippets or instructions that ask the user to open, edit, save, or convert files manually.

### Fixed

- Prevented existing image and document inputs from incorrectly triggering same-format generation tools such as `generate_image`.
- Preserved delivered files and clickable links when a later model step fails, and removed duplicate failure notices.
- Restored ordinary workspace HTML previews while keeping managed HTML media private, authenticated, sandboxed, and safely released after use.
- Made HTML media staging and rollback best-effort, added bounded offline expansion, and switched asset hashing to fixed-size chunks.

## [0.11.12] - 2026-08-16

### Added

- Added an in-app directory browser to chat, tasks, workspace permissions, and settings, replacing the blocking native folder picker.
- Added a configurable default output directory for generated HTML, image, PDF, PowerPoint, Word, and Excel files.

### Changed

- Made output placement follow the user's explicit path first, then the configured default directory, then the active project directory; edits keep the original file path.
- Made “Bypass all” skip file, directory, Shell, Git, and external-action approval prompts while keeping path validation and workspace safety checks.
- Kept long-running tool activity visible and preserved lightweight clickable file receipts without loading entire large files into model context.

### Fixed

- Prevented generated files from overwriting unrelated same-named files and preserved the first delivery path across revisions.
- Prevented artifact-generation tests from leaking HTML, DOCX, PPTX, and other sample files into the repository checkout.
- Removed stale system-picker and per-command-approval wording that contradicted the inline browser and active approval mode.

## [0.11.11] - 2026-08-15

### Fixed

- Preserved every prepared skill, including trusted inline definitions and quality contracts, across top-level, batched, and recursively nested Agent execution.
- Rejected model-supplied inline skill definitions during Agent delegation while keeping registered skills authoritative when identifiers overlap.

## [0.11.10] - 2026-08-15

### Changed

- Expanded the runtime quality layer across every existing built-in, imported, plugin, inline, Job, and nested-Agent skill with category-specific delivery and verification contracts while preserving each skill's specialist workflow and bundled resources.
- Updated every bundled cloud model preset to use exact-model context metadata and current provider model identifiers instead of provider-wide estimates.
- Simplified generated-file viewing to one right-side preview slot and made final delivery filenames real links that open in that slot on a normal click.

### Fixed

- Preserved selected skills through top-level and recursively nested Agent calls, including Job execution and explicit child overrides.
- Sent and retried a real turn cancellation request even when the initial `/api/turns/run` response is still pending.
- Kept intermediate execution files out of the delivery area and non-interactive while allowing only explicitly selected final deliverables to open.
- Prevented the onboarding reminder from covering the composer and send button.

## [0.11.9] - 2026-08-15

### Added

- Added an exact-model capability catalog with verified context windows, output limits, provenance, and conservative fallback for unknown model IDs.
- Added a runtime quality contract for every built-in, imported, seeded, and plugin skill so execution, inspection, repair, verification, and final-file delivery are enforced consistently.

### Changed

- Rebuilt tool execution rows as a stable single-open accordion with inline details, copy controls, live output, and clickable persisted-file links that open in the single right preview area.
- Made the skills library open on a compact 25-item featured set while retaining the complete deterministic catalog under All, including a clear built-in fallback when the server catalog is unavailable.
- Removed the ACCESS eyebrow and replaced the large connector capability legend with a compact, keyboard-accessible popover beside the filters.
- Removed provider-wide context-window assumptions and updated current Gemini and Moonshot model identifiers while preserving labeled legacy choices.

### Fixed

- Prevented execution details from changing height on hover, flashing under the pointer, or overlapping following steps.
- Prevented generated-file previews from mounting alongside another right workbench panel.

## [0.11.0] - 2026-08-13

### Added

- Live interleaved activity stream in chat that shows running tools, streamed
  output tails, and provider fallback notices as text instead of spinner-only
  status, while reasoning text stays compact and private.
- Provider failover and retry visibility through a new `model.failover` turn
  event, surfaced in the chat activity stream.
- Advisory repeat-call guard: consecutive identical tool calls (same tool and
  arguments) inject a gentle system reminder at thresholds 3/5/8 instead of
  letting the loop burn tokens silently.
- Request correlation ids (`X-Request-Id`, userId/sessionId/turnId/jobId) in
  structured server logs via an AsyncLocalStorage log context.

### Changed

- Simplified the model settings page into a compact status strip and focused
  the provider editor on service + API key + detected model count.
- Replaced the handwriting display font (Caveat/Kalam) across the UI with the
  standard semibold typeface for cleaner, more readable headings and buttons.
- Centralized job prompt blocks (artifact rules, code workflow, citation
  guidance, delayed follow-up) into a dedicated module.
- Split the tool-loop heuristics out of the monolithic runtime into a
  dedicated module and extracted provider-failover adapters into their own
  module.

## [0.10.24] - 2026-08-13

### Changed

- Made the chat composer visibly interactive with a persistent boundary,
  clearer placeholder treatment, and a stronger accessible focus state.
- Smoothed execution progress with automatic expansion for new running steps,
  stable animated rows, and batched live output updates.
- Moved approval actions to the right edge of inline permission prompts.

### Fixed

- Made persisted files in execution steps open in the existing preview pane
  only when the displayed path can be matched to the exact artifact.
- Preserved tool arguments across start events and flushed buffered output
  before completion, cancellation, pause, interruption, or failure states.

## [0.10.23] - 2026-08-13

### Changed

- Enabled application permissions and coding tools by default for new installs
  while preserving each user's explicit disabled settings and approval gates.
- Opened the chat workspace directly at startup and removed the retired 3D
  cover page together with its Three.js runtime dependencies.

### Fixed

- Kept write and command-execution tools available when a request asks to
  preserve source content while creating or modifying separate output files.
- Made short continuation messages inherit only the immediately preceding
  explicit execution request, including under concurrent turn processing.
- Preserved `write_file`, `bash_exec`, and `run_command` for long document
  workflows that require real file generation and verification.

## [0.10.22] - 2026-08-13

### Added

- Fed image-producing tool results back to vision-capable models and streamed
  live tool output into active chat turns.
- Added durable pre-mutation file snapshots, the `rewind_files` recovery tool,
  and managed background-process launch, inspection, and termination.
- Expanded lifecycle hooks with `pre_compact`, `subagent_stop`, `notification`,
  and permission events, plus structured argument matchers and
  `allow`/`deny`/`ask` decisions.

### Changed

- Applied hook-supplied pre-compaction prompts to semantic summaries, dispatched
  completion notifications, and combined permission decisions conservatively.

### Fixed

- Preserved the backward-compatible `tool_call_ready` activity shape while
  streaming richer tool progress.
- Cancelled pending approval records when interrupted work disconnects instead
  of leaving stale approval requests behind.

## [0.10.21] - 2026-08-13

### Added

- Added model-aware context-window profiles with catalog defaults, native
  Ollama metadata discovery, and per-provider overrides.

### Changed

- Routed each active model's context window through usage reporting,
  compaction, jobs, subagents, and tool loops instead of relying on one global
  default.

## [0.10.20] - 2026-08-13

### Added

- Added persistent multi-preview tabs for generated files and images, with
  per-tab close controls, keyboard navigation, overflow scrolling, stable
  deduplication, and predictable adjacent-tab handoff.

### Changed

- Adopted pi-inspired live steering at tool boundaries so newer user direction
  supersedes unstarted calls, including the first pending write or command,
  while preserving durable checkpoint, lease, and recovery semantics.

### Fixed

- Removed the retired browser-side tool catalog from context fallback so every
  configurable server tool remains represented without unknown-tool warnings.
- Made HTML and SVG preview helper scripts compatible with the preview CSP so
  switching or closing previews no longer emits blocked inline-script errors.
- Replaced React preview `unsafe-eval` execution with nonce-authorized compiled
  scripts while keeping user source inert until it enters the isolated sandbox.

## [0.10.19] - 2026-08-12

### Added

- Added first-class `run_command`, `patch_file`, `run_test`, `docker_exec`,
  `file_download`, and `git_write` tools, including real Python and Node.js
  execution, structured test results, atomic downloads, and complete Git write
  workflows.
- Added browser navigation, click, type, select, and key-press tools backed by
  the existing snapshot references for interactive E2E testing and debugging.

### Changed

- Enabled the complete coding-agent tool loop by default while preserving
  explicit user disables, directory grants, approval modes, and deployment
  locks.
- Made command execution durable across context compaction, task checkpoints,
  retries, cancellation, output truncation, directory authorization, and
  post-write verification.

### Security

- Isolated permissions for every public tool alias, required explicit approval
  for downloads and Git mutations, and prevented hidden legacy switches from
  silently granting write access.
- Added allowlisted credential injection by environment-variable name with
  permanent blocking of Gugo model/auth secrets, exact output redaction, and
  log minimization for credential-bearing commands.
- Hardened Docker command quoting and missing-runtime errors, download atomicity,
  process-tree termination, and approval-card secret handling.

## [0.10.18] - 2026-08-11

### Added

- Added path-based image inspection and transforms, FFmpeg-powered audio/video
  probing and editing, positioned PDF text extraction with CJK-safe transforms,
  and large-file archive workflows for ZIP plus RAR4/RAR5 listing/extraction.
- Added ZIP creation, archive previews, directory-aware batch renaming, exact
  duplicate manifests, and first-run workspace onboarding for file, Shell, and
  Git execution capabilities.

### Changed

- Strengthened the execution harness to call exposed `write_file`, `bash_exec`,
  `pdf_transform`, and related tools directly, recover from structured errors,
  and verify written outputs instead of returning copy-paste instructions.
- Long user messages now collapse into an accessible preview and can be expanded
  or folded again without hiding attachments or skill-command context.

### Fixed

- Prevented length-truncated tool calls from reaching approval or execution while
  preserving protocol pairing and retry checkpoints for safe regeneration.
- Hardened media parameter validation, PDF Unicode font embedding, archive path
  and expansion checks, atomic writes, cancellation rollback, and approval risk
  classification for destructive transforms.

## [0.10.17] - 2026-08-10

### Added

- Added ordered multi-API web search profiles with per-provider enable controls,
  presets, and automatic failover while keeping credentials server-side.

### Changed

- Reworked execution activity into a compact numbered timeline with structured
  progress and independently collapsible arguments and results.

### Fixed

- Generated file names now open directly in the right workbench, and every
  emitted artifact stays synchronized with the Related Files sidebar.

## [0.10.16] - 2026-08-10

### Fixed

- Restored `write_file`, `edit_file`, and `bash_exec` after read-write directory
  authorization, including across suspended background Job checkpoints.
- Bound Job directory resumes to the active verified grant so authorization
  continues the same task without repeated prompts or stale wait recovery.
- Preserved execution intent when a source PDF must remain unchanged while a
  filled copy and PNG previews are created and verified.

## [0.10.15] - 2026-08-10

### Added

- Added guarded local code execution for explicitly authorized read-write
  directories, including Python runtime discovery and real PDF/image workflows.
- Added managed chat attachments plus durable turn leases, checkpoints, recovery,
  steering, cancellation, and structured tool progress events.

### Changed

- Tool loops now repair safe truncated JSON, validate schemas, retry eligible
  read-only failures, schedule parallel reads, reflect on repeated failures, and
  require real execution and verification evidence before claiming completion.
- Chat activity now separates narrative, tool calls, results, and measured file
  progress while keeping send and stop on one primary composer button.

### Fixed

- Inline directory authorization now opens reliably and resumes the same turn
  automatically with the authorized read, write, listing, and execution tools.
- Hardened Windows absolute-path parsing, authorization propagation, turn replay,
  provider streaming compatibility, and final mutation-verification guards.

## [0.10.14] - 2026-08-08

### Added

- Added pinned conversations and six configurable web-search provider templates
  with connection testing and server-side secret handling.

### Changed

- Generated files are now linked directly in assistant narration, open in the
  right workbench, and suppress duplicate artifact cards below the response.
- Session snapshots now restore persisted artifacts so HTML, Office, and other
  supported files remain available after streaming completes or a chat reloads.

### Fixed

- Hardened HTML and Office preview routing while preserving the selected file
  across turn updates and session recovery.
- Stabilized desktop-pet dragging by ignoring synthetic stationary movement,
  preserving fixed transparent-window bounds, and releasing pointer capture.

## [0.10.13] - 2026-08-08

### Added

- Added branded Gugo icons to the desktop app, floating pet window, Windows
  executable, NSIS installer, and uninstaller.
- Added a complete Web release archive with the server, runtime data, locked
  production dependencies, setup instructions, and an isolated health check.

### Changed

- Release builds now wait for the full Linux/Windows test, coverage, dependency,
  secret-scan, and Docker CI matrix before publishing.
- GitHub Release publishing is now safely repeatable and replaces partial or
  stale assets when a workflow is rerun.
- Desktop updates accept stable releases only and explicitly disallow downgrades.

### Security

- Moved build-only Tailwind typography packages out of the production runtime
  dependency graph and pinned the fixed Nano ID release.
- Added a strict production audit gate for the two currently unpatched,
  unreachable `image-size` advisories inherited from PPTXGenJS; exceptions are
  version-locked and expire automatically on 2026-11-06.

## [0.10.12] - 2026-08-08

### Added

- Added unified right-pane previews for PDF, images and SVG, HTML, Markdown,
  text and code, JSON, XML, CSV/TSV, DOCX, XLS/XLSX/ODS, PPTX, audio, and
  video files, with an independent download fallback.

### Changed

- Generated artifacts now use readable semantic filenames with safe numeric
  suffixes for duplicates.
- Generated-file links in assistant narration now open the persisted file in
  the right pane without repeating the same file card below the response.
- Simplified conversation history rows to retain titles and time groups without
  per-session timestamps, message counts, or aggregate totals.

### Fixed

- Made the full composer surface focus the text input while preserving model,
  permission, attachment, voice, and send controls.
- Kept fast desktop-pet drags alive across Electron window movement and reliably
  released pointer input after dragging, hiding, or losing focus.
- Added inline, range-aware, Unicode-safe artifact responses and explicit MIME
  types for current browser and media formats.

## [0.10.11] - 2026-08-08

### Fixed

- Removed the remaining top-right affordance from skill cards while preserving
  full-card keyboard and pointer access to skill details.

## [0.10.10] - 2026-08-07

### Changed

- Redesigned the skill library with consistent semantic icons, concise localized
  descriptions, uniform cards, and a single unobtrusive details action.
- Reworked the left sidebar around a compact Codex-style hierarchy with a
  persistent collapsed mode, grouped conversation history, clearer active
  states, and improved session metadata.
- Refined generated-file references and the right workbench so file output keeps
  its narrative context and opens consistently without preview-state resets.

### Fixed

- Restored conversation history immediately on the first desktop launch.
- Improved session context-menu dismissal and keyboard interaction.
- Fixed desktop-pet pointer capture, dragging, interaction, and right-click close
  behavior outside the main application window.
- Reduced visual noise in reasoning metadata and ordinary HTML previews.

## [0.10.9] - 2026-08-07

### Added

- Added a compact transparent desktop-pet window that stays visible outside the
  main application, follows task status, supports custom pets, and reacts to
  clicks and dragging.
- Added inline generated-file references that open supported files directly in
  the right workbench.

### Changed

- Simplified and organized the built-in skill library while preserving user
  installed and user-created skills.
- Improved right-workbench resizing, scrolling, and artifact-specific actions.

### Fixed

- Fixed desktop-pet white space and animation flicker.
- Fixed session action menus remaining open after clicking elsewhere.
- Removed presentation-only export actions from ordinary HTML previews.

## [0.10.2] - 2026-08-06

### Fixed

- Made the connector skill frontmatter test accept both LF and CRLF checkouts on Windows runners.

## [0.10.1] - 2026-08-06

### Changed

- Renamed the public project, repository, package, and desktop update source to Gugo.
- Published the Windows desktop installer through the public GitHub Releases channel.

### Added

- Access 中心新增 4 个官方 MCP 一键安装预设（Fetch / Sequential Thinking / Memory / Playwright），与既有 Chrome DevTools 预设并列，装完即可在对话中调用其工具。
- 新增系统内置技能 `connector-operator`（连接器操作员），指导 Agent 正确使用 Notion / GitHub / Slack / Google Drive / QQ 邮箱 / 受管浏览器等已连接服务，含未连接引导与写操作确认纪律。
- 恢复被误删的 `skill-packs/guizang-ppt` 技能包（歸藏网页 PPT，含 316KB 规范快照），并放宽技能导入单文件/系统提示词上限（96KB → 512KB）使其可正常导入。
- Access 连接弹窗在 OAuth 未配置时展示可折叠的"如何启用 OAuth"引导（环境变量 + 配置文档链接）。

### Changed

- Removed trademark-bearing and customer-specific presentation templates from
  the open-source distribution.
- Added an actionable welcome state for new conversations.
- Added automated production dependency license checks and third-party notices.
- Consolidated release documentation and tagged GitHub Release automation.

## [0.10.0] - 2026-07-31

### Added

- Server-owned chat turns with recovery, approvals, cancellation, and artifacts.
- Provider, MCP, memory, job, subagent, connector, and workspace tool support.
- Local-first single-user mode with optional multi-user authentication.

[Unreleased]: https://github.com/lichangjiang932-ship-it/Gugo/compare/v0.11.49...HEAD
[0.11.49]: https://github.com/lichangjiang932-ship-it/Gugo/compare/v0.11.48...v0.11.49
[0.11.48]: https://github.com/lichangjiang932-ship-it/Gugo/compare/v0.11.47...v0.11.48
[0.11.47]: https://github.com/lichangjiang932-ship-it/Gugo/compare/v0.11.46...v0.11.47
[0.11.46]: https://github.com/lichangjiang932-ship-it/Gugo/compare/v0.11.45...v0.11.46
[0.11.45]: https://github.com/lichangjiang932-ship-it/Gugo/compare/v0.11.44...v0.11.45
[0.11.44]: https://github.com/lichangjiang932-ship-it/Gugo/compare/v0.11.43...v0.11.44
[0.11.43]: https://github.com/lichangjiang932-ship-it/Gugo/compare/v0.11.42...v0.11.43
[0.11.42]: https://github.com/lichangjiang932-ship-it/Gugo/compare/v0.11.41...v0.11.42
[0.11.40]: https://github.com/lichangjiang932-ship-it/Gugo/compare/v0.11.39...v0.11.40
[0.11.39]: https://github.com/lichangjiang932-ship-it/Gugo/compare/v0.11.38...v0.11.39
[0.11.38]: https://github.com/lichangjiang932-ship-it/Gugo/compare/v0.11.37...v0.11.38
[0.11.37]: https://github.com/lichangjiang932-ship-it/Gugo/compare/v0.11.36...v0.11.37
[0.11.36]: https://github.com/lichangjiang932-ship-it/Gugo/compare/v0.11.35...v0.11.36
[0.11.35]: https://github.com/lichangjiang932-ship-it/Gugo/compare/v0.11.34...v0.11.35
[0.11.34]: https://github.com/lichangjiang932-ship-it/Gugo/compare/v0.11.33...v0.11.34
[0.11.33]: https://github.com/lichangjiang932-ship-it/Gugo/compare/v0.11.32...v0.11.33
[0.11.32]: https://github.com/lichangjiang932-ship-it/Gugo/compare/v0.11.31...v0.11.32
[0.11.31]: https://github.com/lichangjiang932-ship-it/Gugo/compare/v0.11.30...v0.11.31
[0.10.24]: https://github.com/lichangjiang932-ship-it/Gugo/compare/v0.10.23...v0.10.24
[0.10.23]: https://github.com/lichangjiang932-ship-it/Gugo/compare/v0.10.22...v0.10.23
[0.10.22]: https://github.com/lichangjiang932-ship-it/Gugo/releases/tag/v0.10.22
[0.10.21]: https://github.com/lichangjiang932-ship-it/Gugo/releases/tag/v0.10.21
[0.10.20]: https://github.com/lichangjiang932-ship-it/Gugo/releases/tag/v0.10.20
[0.10.19]: https://github.com/lichangjiang932-ship-it/Gugo/releases/tag/v0.10.19
[0.10.18]: https://github.com/lichangjiang932-ship-it/Gugo/releases/tag/v0.10.18
[0.10.17]: https://github.com/lichangjiang932-ship-it/Gugo/releases/tag/v0.10.17
[0.10.16]: https://github.com/lichangjiang932-ship-it/Gugo/releases/tag/v0.10.16
[0.10.15]: https://github.com/lichangjiang932-ship-it/Gugo/releases/tag/v0.10.15
[0.10.14]: https://github.com/lichangjiang932-ship-it/Gugo/releases/tag/v0.10.14
[0.10.13]: https://github.com/lichangjiang932-ship-it/Gugo/releases/tag/v0.10.13
[0.10.12]: https://github.com/lichangjiang932-ship-it/Gugo/releases/tag/v0.10.12
[0.10.11]: https://github.com/lichangjiang932-ship-it/Gugo/releases/tag/v0.10.11
[0.10.10]: https://github.com/lichangjiang932-ship-it/Gugo/releases/tag/v0.10.10
[0.10.9]: https://github.com/lichangjiang932-ship-it/Gugo/releases/tag/v0.10.9
[0.10.2]: https://github.com/lichangjiang932-ship-it/Gugo/releases/tag/v0.10.2
[0.10.1]: https://github.com/lichangjiang932-ship-it/Gugo/releases/tag/v0.10.1
[0.10.0]: https://github.com/lichangjiang932-ship-it/Gugo/releases/tag/v0.10.0
